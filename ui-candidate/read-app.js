import { loadOverview, loadTaskDetail } from "./read-api.js";
import { terminalActivityState } from "../web/terminal-status.js";

const $ = selector => document.querySelector(selector);
const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const date = value => { const n = Date.parse(value); return Number.isFinite(n) ? new Date(n).toLocaleString("zh-CN", { hour12: false }) : "未记录"; };
const taskStates = { pending: ["wait", "等待领取"], in_progress: ["run", "执行中"], awaiting_review: ["attn", "等待审查 / 检查"], waiting_on_implementation: ["wait", "等待实现"], completed: ["off", "已完成"], blocked: ["err", "需要处理"], cancelled: ["off", "已取消"] };
const terminalStates = { working: ["run", "近期有活动"], idle: ["wait", "等待输入"], needs_input: ["attn", "等待权限 / 输入"], error: ["err", "本轮失败"], exited: ["off", "已退出"], starting: ["wait", "正在启动"], unknown: ["unknown", "状态待确认"], unconfirmed: ["unknown", "活动待确认"] };
const S = { view: "tasks", tasks: null, terminals: null, relatedTerminals: [], projects: [], selected: null, detailSequence: 0, loading: false };
const same = (a, b) => a?.project === b?.project && a?.id === b?.id;
const badge = ([kind, text]) => `<span class="status ${kind}">${esc(text)}</span>`;
const taskState = task => {
  if (task.settlement?.state === "checks_pending") return ["attn", "等待主控检查"];
  if (task.status === "in_progress" && task.executionObservation?.state === "interrupted") return ["attn", "执行已中断"];
  if (task.status === "in_progress" && task.executionObservation?.state === "unknown") return ["unknown", "执行待确认"];
  return taskStates[task.status] ?? ["unknown", "状态待确认"];
};
const windowState = terminal => terminalStates[terminalActivityState(terminal)] ?? terminalStates.unknown;
const tool = terminal => `<span class="tool ${terminal.agentType === "codex" ? "codex" : "cc"}">${terminal.agentType === "codex" ? "Codex" : terminal.agentType === "claude" ? "CC" : "执行者"}</span>`;
const channel = terminal => terminal.channel?.name ?? terminal.recordedChannel?.name ?? "渠道未记录";
const pair = (key, value) => `<dt>${esc(key)}</dt><dd>${esc(value ?? "未记录")}</dd>`;
const section = (title, body) => `<section class="section"><h3>${esc(title)}</h3>${body}</section>`;
const textSection = (title, value) => value ? section(title, `<p class="detail-text">${esc(value)}</p>`) : "";
const associated = task => (S.terminals ?? []).filter(t => t.project === task.project &&
  [task.execution?.agentId, task.assignedAgentId, task.targetAgentId].filter(Boolean).includes(t.agentId));

function setView(view) {
  S.view = view;
  closeDetail(false);
  $("#status").value = "";
  document.querySelectorAll("[data-view]").forEach(button => button.setAttribute("aria-pressed", String(button.dataset.view === view)));
  $("#list").setAttribute("aria-label", view === "tasks" ? "任务列表" : "CLI 列表");
  const states = view === "tasks" ? taskStates : terminalStates;
  $("#status").innerHTML = '<option value="">全部状态</option>' + Object.entries(states).map(([key, [, label]]) => `<option value="${key}">${esc(label)}</option>`).join("");
  paintList();
}

function paintList() {
  const data = S[S.view];
  if (data === null) { $("#list").innerHTML = '<div class="empty">尚未取得列表，请刷新重试</div>'; return; }
  const query = $("#query").value.trim().toLocaleLowerCase();
  const project = $("#project").value;
  const status = $("#status").value;
  const rows = data.filter(row => (!project || row.project === project) &&
    (!query || [row.title, row.project, row.id, row.channel?.name].some(value => String(value ?? "").toLocaleLowerCase().includes(query))) &&
    (!status || (S.view === "tasks" ? row.status : terminalActivityState(row)) === status));
  const attributes = row => `data-id="${esc(row.id)}" data-project="${esc(row.project)}" aria-pressed="${same(S.selected, row)}"`;
  const renderTask = row => {
    const windows = associated(row);
    const executor = windows.length === 1 ? windows[0].title : windows.length > 1 ? `${windows.length} 个关联 CLI` : row.execution?.agentType ?? "未确认关联 CLI";
    return `<button type="button" class="task-row${same(S.selected, row) ? " selected" : ""}" ${attributes(row)}>
      <span><span class="task-title">${esc(row.title)}</span><span class="sub">${esc(row.project)}</span></span>
      <span class="c-who task-who"><span class="t">${esc(executor)}</span></span>
      <span class="c-status">${badge(taskState(row))}</span><span class="time" title="${esc(date(row.updatedAt))}">${esc(row.updatedAt ? date(row.updatedAt).split(" ").at(-1) : "未记录")}</span></button>`;
  };
  if (S.view === "tasks") {
    const groups = [ ["需要处理", row => ["blocked", "awaiting_review"].includes(row.status)], ["进行中", row => !["blocked", "awaiting_review", "completed", "cancelled"].includes(row.status)], ["已结束", row => ["completed", "cancelled"].includes(row.status)] ];
    $("#list").innerHTML = groups.map(([name, predicate]) => {
      const group = rows.filter(predicate);
      return group.length ? `<div class="group-label">${name}<span class="n">${group.length}</span></div>${group.map(renderTask).join("")}` : "";
    }).join("");
  } else {
    $("#list").innerHTML = rows.map(row => `<button type="button" class="cli-row${same(S.selected, row) ? " selected" : ""}" ${attributes(row)}>
      <span><span class="name">${tool(row)}<span class="t">${esc(row.title)}</span></span><span class="sub">${esc(channel(row))} · ${esc(row.project)}</span></span>
      <span class="c-conv"><span class="conv-title">${esc(row.session?.title ?? (row.nativeSessionId ? "已关联会话" : "未记录当前会话"))}</span><span class="sub">${esc(row.model ?? "模型未记录")}</span></span>
      <span class="c-status">${badge(windowState(row))}</span></button>`).join("");
  }
  if (!rows.length) $("#list").innerHTML = '<div class="empty">没有符合条件的记录</div>';
}

function detailHeader(item, status) {
  return `<div class="detail-head"><div class="row1"><button class="icon-btn back" data-close aria-label="关闭详情">←</button><h2 tabindex="-1">${esc(item.title)}</h2>${badge(status)}</div><div class="meta"><span>${esc(item.project)}</span></div></div>`;
}

function paintTerminal(terminal) {
  const source = terminal.desktopSource;
  const sources = terminal.desktopSources ?? (source ? [source] : []);
  const sourceList = sources.length ? sources.map(item => `<div class="section"><p>${esc(item.title ?? item.threadId)}${item.threadId === source?.threadId ? ' · 当前上下文' : ''}</p><p class="note">${esc(item.threadId)}</p></div>`).join("") : '<p class="note">未记录 Desktop 关联</p>';
  const activity = terminal.activity;
  const settings = pair("渠道", channel(terminal)) + pair("已配置模型", terminal.model) + pair("会话报告模型", terminal.reportedModel) + pair("思考等级", terminal.effort) +
    (terminal.agentType === "codex" ? pair("沙箱", terminal.sandbox) + pair("审批方式", terminal.approvalPolicy) : pair("权限模式", terminal.permissionMode));
  $("#detail").innerHTML = detailHeader(terminal, windowState(terminal)) + `<div class="detail-body">` +
    section("窗口观察", `<dl class="dual">${pair("最后活动", date(activity?.updatedAt))}${pair("活动事件", activity?.event)}${pair("自动收件", terminal.autoReceive === true ? "已开启" : terminal.autoReceive === false ? "未开启" : "未知")}</dl><p class="note">窗口活动与任务领取、完成回执分别记录。</p>`) +
    section("当前设置", `<dl class="dual">${settings}</dl>`) +
    section("关联 Desktop", (!source && sources.length ? '<p class="note">当前未选默认来源。</p>' : '') + sourceList + '<p class="note">当前来源用于读取上下文；任务回信仍按各自的接收窗口发送。</p>') +
    section("标识与目录", `<dl class="kv">${pair("CLI ID", terminal.id)}${pair("当前会话", terminal.nativeSessionId)}${pair("目录", terminal.cwd)}</dl>`) +
    '<p class="note">本候选只读取状态；窗口打开、设置修改和会话管理仍使用正式面板。</p></div>';
}

function paintTask(result) {
  const { task, handoff, terminal, terminals, errors, consistent } = result;
  const detailTask = consistent ? { ...task, settlement: handoff?.task?.settlement ?? task.settlement,
    executionObservation: handoff?.execution?.observation ?? task.executionObservation } : task;
  const time = consistent ? handoff?.task?.elapsedLimit : null;
  const settlement = detailTask.settlement;
  const windows = terminals ?? (terminal ? [terminal] : []);
  S.relatedTerminals = windows;
  if (S.terminals) S.terminals = S.terminals.map(item => windows.find(fresh => same(item, fresh)) ?? item);
  let body = consistent === false ? '<div class="section callout attn">任务在读取过程中发生变化，请刷新后查看检查状态。</div>' : "";
  if (errors?.length) body += '<div class="section callout attn">部分详情未能读取；未确认的状态不会显示为成功。</div>';
  body += section("任务回执", `<dl class="dual">${pair("状态", taskState(detailTask)[1])}${pair("尝试次数", `${task.attempts ?? "未知"} / ${task.maxAttempts ?? "未知"}`)}${pair("更新时间", date(task.updatedAt))}${pair("执行方式", task.execution?.runtime)}</dl>`);
  if (detailTask.executionObservation?.state === "interrupted") body += '<p class="section callout attn">记录中的执行进程已退出，任务尚未结算。请由主控核对后决定如何继续。</p>';
  else if (task.status === "in_progress" && detailTask.executionObservation?.state === "unknown") body += '<p class="section note">任务已领取，当前执行进程尚未确认。可查看关联 CLI 的活动记录。</p>';
  if (settlement) body += section("主控检查", `<p>${esc(({ checks_pending: "执行者已报告，等待主控运行检查。", passed: "主控检查已通过。", failed: "本次结算未通过，请查看下一步。" })[settlement.state] ?? "检查状态待确认")}</p><dl class="dual">${pair("报告时间", date(settlement.reportedAt))}${pair("结算时间", date(settlement.settledAt))}</dl>`);
  if (time) body += section("时间限制", `<p class="${time.overdue ? "callout attn" : "note"}">${time.overdue ? "已超过设定时间，CLI 窗口不会因此停止。" : "尚未超过设定时间。"}</p><dl class="dual">${pair("限制", Number.isFinite(time.limitMs ?? time.timeoutMs) ? `${Math.round((time.limitMs ?? time.timeoutMs) / 60000)} 分钟` : "未记录")}${pair("截止时间", time.deadlineAt ? date(time.deadlineAt) : null)}</dl>`);
  if (windows.length) body += section("关联 CLI", windows.map(t => `<button class="cli-link-box associated" data-terminal="${esc(t.id)}" data-project="${esc(t.project)}"><span class="who"><b>${esc(t.title)}</b><span>${esc(channel(t))} · ${esc(windowState(t)[1])}</span></span><span>查看 CLI →</span></button>`).join(""));
  else body += section("关联 CLI", '<p class="note">未确认关联窗口。</p>');
  body += textSection("任务说明", task.goal) + textSection("结果摘要", task.summary) + textSection("下一步", task.nextAction) + textSection("验证记录", task.verification);
  body += `<details class="section"><summary>任务标识与回传</summary><dl class="kv">${pair("任务 ID", task.id)}${pair("回传窗口", task.replyToAgentId)}${pair("版本", task.revision)}</dl></details>`;
  $("#detail").innerHTML = detailHeader(detailTask, taskState(detailTask)) + `<div class="detail-body">${body}</div>`;
}

async function select(project, id, focus = true, relatedTerminal = null) {
  const item = relatedTerminal ?? (S[S.view] ?? []).find(row => row.project === project && row.id === id);
  if (!item) return;
  S.selected = { project, id };
  const sequence = ++S.detailSequence;
  paintList();
  document.body.classList.add("detail-open");
  if (S.view === "terminals") paintTerminal(item);
  else {
    $("#detail").innerHTML = detailHeader(item, taskState(item)) + '<div class="empty" role="status">正在读取详情…</div>';
    try {
      const result = await loadTaskDetail(project, id);
      if (sequence !== S.detailSequence) return;
      paintTask(result);
    } catch {
      if (sequence !== S.detailSequence) return;
      $("#detail").innerHTML = detailHeader(item, taskState(item)) + '<div class="empty" role="alert">详情读取失败，请刷新重试。</div>';
    }
  }
  if (focus) $("#detail h2")?.focus();
}

function closeDetail(focus = true) {
  const previous = S.selected;
  S.selected = null;
  S.detailSequence++;
  document.body.classList.remove("detail-open");
  $("#detail").innerHTML = `<div class="empty">选择一个${S.view === "tasks" ? "任务" : " CLI"}查看详情</div>`;
  paintList();
  if (focus && previous) [...document.querySelectorAll("#list [data-id]")].find(row => row.dataset.id === previous.id && row.dataset.project === previous.project)?.focus();
}

async function refresh() {
  if (S.loading) return;
  S.loading = true;
  $("#refresh").disabled = true;
  $("#load-status").textContent = "正在读取本机数据…";
  try {
    const result = await loadOverview();
    if (result.tasks !== null) S.tasks = result.tasks;
    if (result.terminals !== null) S.terminals = result.terminals;
    const priorProject = $("#project").value;
    const projects = [...new Set([...(result.projects ?? []), ...(S.tasks ?? []).map(t => t.project), ...(S.terminals ?? []).map(t => t.project)])].sort();
    $("#project").innerHTML = '<option value="">全部项目</option>' + projects.map(p => `<option value="${esc(p)}">${esc(p)}</option>`).join("");
    if (projects.includes(priorProject)) $("#project").value = priorProject;
    $("#count-tasks").textContent = S.tasks?.length ?? "…";
    $("#count-terminals").textContent = S.terminals?.length ?? "…";
    const failed = result.errors?.length > 0;
    $("#load-status").classList.toggle("error", failed);
    $("#load-status").textContent = failed ? "部分数据未能刷新；已保留的列表和计数可能过期。请稍后重试。" : `本机数据 · 更新于 ${date(result.observedAt)} · 计数为未归档任务和 CLI 数量`;
    paintList();
    if (S.selected) {
      if ((S[S.view] ?? []).some(row => same(row, S.selected))) await select(S.selected.project, S.selected.id, false);
      else closeDetail(false);
    }
  } catch {
    $("#load-status").classList.add("error");
    $("#load-status").textContent = "无法刷新本机数据；已有列表可能过期，请重试。";
  } finally { S.loading = false; $("#refresh").disabled = false; }
}

document.querySelectorAll("[data-view]").forEach(button => button.addEventListener("click", () => setView(button.dataset.view)));
$("#list").addEventListener("click", event => { const row = event.target.closest("[data-id]"); if (row) select(row.dataset.project, row.dataset.id); });
$("#detail").addEventListener("click", event => {
  if (event.target.closest("[data-close]")) closeDetail();
  const button = event.target.closest("[data-terminal]");
  if (button) {
    const related = S.relatedTerminals.find(item => item.project === button.dataset.project && item.id === button.dataset.terminal);
    $("#query").value = "";
    $("#project").value = button.dataset.project;
    setView("terminals");
    select(button.dataset.project, button.dataset.terminal, true, related);
  }
});
$("#query").addEventListener("input", paintList);
$("#project").addEventListener("change", paintList);
$("#status").addEventListener("change", paintList);
$("#refresh").addEventListener("click", refresh);
$("#theme").addEventListener("click", () => { document.documentElement.dataset.theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark"; });
document.addEventListener("keydown", event => { if (event.key === "Escape" && S.selected) closeDetail(); });
setView("tasks");
refresh();
