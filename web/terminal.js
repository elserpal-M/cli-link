import { request, addInstruction, submission } from "/client.js";

const $ = (selector) => document.querySelector(selector);
const taskId = new URL(location.href).searchParams.get("id");
const project = new URL(location.href).searchParams.get("project");
let language = navigator.language.toLowerCase().startsWith("zh") ? "zh" : "en";
try { const saved = localStorage.getItem("agent-bridge-language"); if (["zh", "en"].includes(saved)) language = saved; } catch {}
const dictionary = {
  "CLI output": "CLI 输出", Pause: "暂停", Resume: "继续", Refresh: "刷新", Language: "界面语言",
  "Follow output": "跟随输出", Activity: "执行活动", "Add instruction": "追加指令", Instruction: "补充指令",
  "Queue instruction": "排入下一轮", "Run follow-up": "开始后续一轮", "Save instruction": "保存指令", "Submitting...": "正在提交…",
  "CLI default": "CLI 默认模型", "Execution not recorded": "执行端未记录",
  "Public assistant output, with known secrets masked. Work content may still appear. This is an output viewer; instructions are queued for the next run.": "此处显示公开回复，已遮蔽常见密钥，但仍可能含有工作内容。这是输出查看器，追加指令会交给下一轮。",
  "Public output was not captured for this run. Start future coordinator runs with --terminal-output to enable it.": "本轮未采集公开输出。后续启动协调器时添加 --terminal-output 可开启采集。",
  "Waiting for public output...": "正在等待公开输出…", "No recorded output.": "暂无输出记录。",
  "Next-run instructions preserve the current work and do not interrupt the running CLI.": "补充指令会在后续一轮领取，保留当前工作，不中断正在执行的 CLI。",
  "Task is blocked. Instruction delivery is paused until the task is resumed.": "任务已阻塞，指令接收已暂停，等待任务恢复。",
  "Instruction saved. Open the task panel to check delivery status.": "指令已保存，可在任务面板查看接收状态。",
  "Unable to submit. Your draft is kept; retry to check the same request.": "提交未得到确认，草稿已保留；重试会核对同一请求，避免重复。",
  "Connection unavailable. The last received output is kept.": "连接不可用，已保留最近收到的输出。",
  "Task changed. Refresh and try again.": "任务已变化，请刷新后重试。草稿已保留。",
  "Refresh the dashboard before submitting an instruction.": "请刷新后重新提交指令。",
  "Dashboard is read only": "当前面板为只读模式",
  "JSON request required": "请使用 JSON 格式提交请求。",
  "This request ID was already used for a different instruction.": "该请求标识已被另一条指令使用。",
  "Task not found": "任务不存在",
  "The panel is restarting for an update. Please wait.": "面板正在重启以完成更新，请稍候。",
  "CLI Link service is unavailable. Retry after checking its process.": "CLI Link 服务不可用，请检查服务后重试。",
  "Cancelled tasks cannot receive instructions.": "已取消的任务无法接收追加指令。",
  "Instruction limit reached. Create a new task.": "指令记录已达上限，请创建新任务。",
  "Wait for the current review to finish before reopening implementation.": "请等当前审查结束，再追加实现要求。",
  "Unable to queue this instruction in the current task state.": "当前任务状态暂时无法追加指令。",
  "Invalid instruction request": "指令请求无效", "Starting": "正在启动", "Initialized": "已初始化",
  "Responding": "正在回复", "Using tools": "正在调用工具", "Reading": "读取文件", "Searching": "搜索",
  "Editing": "修改文件", "Running command": "运行命令", "Tool operation": "工具操作", "Other operation": "其他操作",
  "Result received": "收到结果", "Verifying": "正在验证", "Run finished": "本轮已完成", "Run failed": "本轮未完成", "Interrupted": "已中断",
  "Pending": "待执行", "In progress": "进行中", "Completed": "已完成", "Blocked": "已阻塞", "Cancelled": "已取消",
  "Implementation": "实现", "Review": "审查", "Research": "研究", "Coordination": "协调",
  "Model reported by CLI": "CLI 回报的模型", "Model requested for this run": "本轮指定的模型", "Model identity was not recorded": "未记录模型身份",
  "Previous run": "上一轮", "Waiting on implementation": "等待实现", "Awaiting review": "等待审查",
  "Execution status is unconfirmed": "执行状态待确认",
  "Execution has stopped. Read the task handoff before resuming.": "执行已中断，恢复前请先查看任务的接手资料。",
  "Model from the selected channel": "所选渠道提供的模型",
};
const t = (value) => language === "zh" ? dictionary[value] || value : value;
const labels = { starting: "Starting", initialized: "Initialized", initialization: "Initialized", model_response: "Responding", response: "Responding", tool_use: "Using tools", read: "Reading", search: "Searching", edit: "Editing", command: "Running command", tool: "Tool operation", other: "Other operation", result: "Result received", verifying: "Verifying", completed: "Run finished", failed: "Run failed", interrupted: "Interrupted" };
let data;
let paused = false;
let loading = false;
let sending = false;
let pendingSubmission;
let feedback = "";
let lastRefresh = 0;
let outputKey = "";
function node(tag, className, text) {
  const item = document.createElement(tag);
  item.className = className || "";
  item.textContent = text ?? "";
  return item;
}
function render() {
  document.documentElement.lang = language === "zh" ? "zh-CN" : "en-US";
  $("#language").value = language;
  $("#language").setAttribute("aria-label", t("Language"));
  for (const [selector, text] of [["#terminal-pause", paused ? "Resume" : "Pause"], ["#terminal-refresh", "Refresh"], ["#follow-label", "Follow output"], ["#activity-label", "Activity"], ["#instruction-label", "Add instruction"]]) $(selector).textContent = t(text);
  $("#instruction-help").textContent = t("Next-run instructions preserve the current work and do not interrupt the running CLI.");
  $("#terminal-input").setAttribute("aria-label", t("Instruction"));
  $("#terminal-feedback").textContent = t(feedback);
  document.title = `${t("CLI output")} · CLI Link`;
  if (!data) {
    $("#terminal-title").textContent = t("CLI output");
    $("#terminal-send").textContent = t("Queue instruction");
    return;
  }
  const { task, progress, output } = data;
  $("#terminal-title").textContent = task.title;
  const execution = task.execution;
  const terminal = !execution ? t("Execution not recorded") : execution.agentType === "claude" ? "Claude Code" : execution.agentType === "codex" ? (execution.runtime === "desktop" ? "Codex Desktop" : "Codex CLI") : execution.agentId;
  const model = progress?.reportedModel || execution?.model;
  $("#terminal-identity").textContent = [terminal, model || (execution?.runtime === "cli" ? t("CLI default") : null), execution?.channel?.name, t(task.kind.replace(/^./, (value) => value.toUpperCase()))].filter(Boolean).join(" · ");
  $("#terminal-identity").title = t(progress?.reportedModel ? "Model reported by CLI" : execution?.modelSource === "channel" ? "Model from the selected channel" : model ? "Model requested for this run" : "Model identity was not recorded");
  const interrupted = task.status === "in_progress" && task.executionObservation?.state === "interrupted";
  const status = interrupted ? "interrupted" : task.status;
  const running = task.status === "in_progress" && task.executionObservation?.state === "running";
  const statusText = t(status.replaceAll("_", " ").replace(/^./, (value) => value.toUpperCase()));
  const stageText = task.status === "in_progress" && task.executionObservation?.state === "unknown" ? t("Execution status is unconfirmed") : progress?.stage ? t(labels[progress.stage] || "Other operation") : "";
  $("#terminal-status").textContent = interrupted || task.status === "completed" || !stageText ? statusText
    : `${statusText} · ${task.status === "in_progress" ? "" : t("Previous run") + ": "}${stageText}`;
  $("#terminal-note").textContent = t(execution?.outputEnabled ? "Public assistant output, with known secrets masked. Work content may still appear. This is an output viewer; instructions are queued for the next run." : "Public output was not captured for this run. Start future coordinator runs with --terminal-output to enable it.");
  const log = $("#output-log");
  const key = JSON.stringify([language, execution?.attempt, status, running, output]);
  if (key !== outputKey) {
    outputKey = key;
    const scrollTop = log.scrollTop;
    log.replaceChildren(...(output?.entries || []).map((entry) => {
      const row = node("div", "output-entry");
      row.append(node("time", "", new Date(entry.at).toLocaleTimeString(language === "zh" ? "zh-CN" : "en-US")), node("pre", "", entry.text));
      return row;
    }));
    if (!output?.entries?.length) log.append(node("p", "terminal-note", t(running && execution?.outputEnabled ? "Waiting for public output..." : "No recorded output.")));
    log.scrollTop = $("#terminal-follow").checked ? log.scrollHeight : scrollTop;
  }
  $("#activity-log").replaceChildren(...(progress?.events || []).map((entry) => node("li", "", `${new Date(entry.at).toLocaleTimeString(language === "zh" ? "zh-CN" : "en-US")}  ${t(labels[entry.category] || "Other operation")}`)));
  const disabled = data.readOnly || task.status === "cancelled";
  $("#terminal-input").disabled = disabled || sending;
  $("#terminal-send").disabled = disabled || sending || !$("#terminal-input").value.trim();
  $("#terminal-send").textContent = t(sending ? "Submitting..." : ["completed", "blocked"].includes(task.status) ? "Run follow-up" : task.status === "in_progress" ? "Queue instruction" : "Save instruction");
  if (disabled) $("#instruction-help").textContent = t(data.readOnly ? "Dashboard is read only" : "Cancelled tasks cannot receive instructions.");
  else if (interrupted) $("#instruction-help").textContent = t("Execution has stopped. Read the task handoff before resuming.");
  else if (task.status === "blocked") $("#instruction-help").textContent = t("Task is blocked. Instruction delivery is paused until the task is resumed.");
}
async function refresh() {
  if (loading) return;
  loading = true;
  $("#terminal-refresh").disabled = true;
  try {
    data = await request(`/api/terminal?id=${encodeURIComponent(taskId || "")}${project ? `&project=${encodeURIComponent(project)}` : ""}`);
    $("#terminal-error").hidden = true;
    render();
  } catch {
    $("#terminal-error").hidden = false;
    $("#terminal-error").textContent = t("Connection unavailable. The last received output is kept.");
  } finally {
    loading = false;
    $("#terminal-refresh").disabled = false;
  }
}
$("#terminal-pause").addEventListener("click", () => { paused = !paused; render(); if (!paused) refresh(); });
$("#terminal-refresh").addEventListener("click", refresh);
$("#terminal-follow").addEventListener("change", () => { if ($("#terminal-follow").checked) $("#output-log").scrollTop = $("#output-log").scrollHeight; });
$("#language").addEventListener("change", (event) => {
  language = event.target.value;
  try { localStorage.setItem("agent-bridge-language", language); } catch {}
  render();
});
$("#terminal-input").addEventListener("input", render);
$("#terminal-input").addEventListener("keydown", (event) => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); $("#terminal-form").requestSubmit(); } });
$("#terminal-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const body = $("#terminal-input").value.trim();
  if (!body || !data || sending) return;
  pendingSubmission = submission(pendingSubmission, body);
  sending = true;
  feedback = "";
  render();
  try {
    await addInstruction({ taskId, expectedRevision: data.task.revision, ...pendingSubmission }, data.task.project || project);
    $("#terminal-input").value = "";
    pendingSubmission = null;
    feedback = "Instruction saved. Open the task panel to check delivery status.";
  } catch (error) {
    feedback = error.status || error.message === "Dashboard is read only" ? error.message : "Unable to submit. Your draft is kept; retry to check the same request.";
  } finally {
    sending = false;
    await refresh();
    render();
  }
});
setInterval(() => {
  if (paused || document.hidden) return;
  const interval = data?.task.status === "in_progress" && data.task.executionObservation?.state === "running" ? 1000 : 5000;
  if (Date.now() - lastRefresh >= interval) { lastRefresh = Date.now(); refresh(); }
}, 1000);
render();
refresh();
