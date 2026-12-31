import { readWorkDeletion, deleteWork } from "/client.js";

export const workDeletionTranslations = {
  "Loading...": "加载中…",
  "Delete work {title} permanently": "彻底删除工作“{title}”",
  "Delete work permanently": "彻底删除工作项",
  "This removes the listed tasks, reports and messages. It cannot be undone. Project files, worktrees and conversations are kept.": "将删除下列任务、结果和消息，无法撤销。项目文件、工作树和对话会保留。",
  "Tasks: {tasks} · Reports: {packets} · Messages: {messages}": "{tasks} 个任务 · {packets} 份结果 · {messages} 条消息",
  "This work cannot be deleted yet.": "此工作暂时不能删除。",
  "Work or checks are still active": "任务或检查尚在进行",
  "Another work item still references this record": "其他工作仍在引用此记录",
  "Execution is running or cannot be confirmed": "执行仍在运行，或状态无法确认",
  "A CLI window still holds this work": "CLI 窗口仍占有此工作",
  "The reserved CLI window cannot be confirmed": "无法确认已预约的 CLI 窗口状态",
  "A result delivery is in progress or unconfirmed": "结果正在发送，或送达情况尚未确认",
  "Record identity needs investigation": "记录身份不一致，需要核对",
  "Refresh deletion preview": "刷新删除预览",
  "The work changed. Review a fresh preview before deleting.": "工作内容已变化，请刷新预览后重新确认。",
  "Deletion is not confirmed. Retry the same request to check its result.": "删除结果尚未确认。请重试同一请求核对结果。",
  "Records removed; local file cleanup is incomplete. Retry cleanup.": "记录已移除，但本地文件尚未清理完。请重试清理。",
  "Unable to load the deletion preview.": "无法读取删除预览。",
  "Deletion cleanup": "删除清理",
  "Retry deletion cleanup": "重试删除清理",
  "Some work deletions need file cleanup.": "部分已删除工作仍有文件待清理。",
  "Work permanently deleted.": "工作项已彻底删除。",
};
const blockerText = {
  work_active: "Work or checks are still active",
  work_referenced: "Another work item still references this record",
  packet_owned_elsewhere: "Another work item still references this record",
  work_execution_active: "Execution is running or cannot be confirmed",
  work_terminal_reserved: "A CLI window still holds this work",
  work_terminal_unknown: "The reserved CLI window cannot be confirmed",
  work_delivery_unconfirmed: "A result delivery is in progress or unconfirmed",
};
const node = (tag, text, className) => {
  const element = document.createElement(tag);
  if (text != null) element.textContent = text;
  if (className) element.className = className;
  return element;
};

export function createWorkDeletion({ t, readOnly, onDeleted }) {
  let current = null;
  let pendingSignature = null;
  const button = (text, action, className = "text-action") => {
    const element = node("button", t(text), className);
    element.type = "button";
    element.addEventListener("click", action);
    return element;
  };
  function open(item, trigger) {
    if (current?.busy) return;
    current?.dialog.close();
    const dialog = node("dialog", null, "work-delete-dialog");
    dialog.setAttribute("aria-labelledby", "work-delete-title");
    const title = node("h2", t("Delete work permanently"));
    title.id = "work-delete-title";
    const content = node("div"), feedback = node("p", null, "form-feedback");
    feedback.setAttribute("role", "status");
    const actions = node("div", null, "terminal-window-actions");
    const view = { dialog, busy: false, plan: null, request: null, live: true, uncertain: false };
    current = view;
    const cancel = button("Cancel", () => dialog.close());
    const reload = button("Refresh deletion preview", load);
    const confirm = button("Confirm permanent deletion", submit, "text-action danger-action");
    actions.append(cancel, reload, confirm);
    dialog.append(title, node("p", item.title || item.target.id),
      node("p", t("This removes the listed tasks, reports and messages. It cannot be undone. Project files, worktrees and conversations are kept.")),
      content, feedback, actions);
    function paint() {
      cancel.disabled = view.busy;
      reload.disabled = view.busy;
      confirm.disabled = view.busy || readOnly() || !view.plan || !!view.plan.blockers?.length;
      confirm.textContent = t(view.plan?.state === "cleanup_pending" ? "Retry deletion cleanup" :
        view.uncertain ? "Retry confirmation" : "Confirm permanent deletion");
    }
    async function load() {
      if (view.busy) return;
      view.busy = true; paint();
      feedback.textContent = t("Loading...");
      try {
        const plan = await readWorkDeletion(item.target, item.project);
        if (!view.live) return;
        view.plan = plan;
        view.uncertain = false;
        view.request = plan.state === "cleanup_pending"
          ? { requestId: plan.requestId, target: plan.target, token: plan.token, confirmation: "DELETE_WORK" } : null;
        const tasks = plan.tasks ?? (plan.taskIds ?? []).map(id => ({ id }));
        const packets = plan.packets ?? (plan.packetIds ?? []).map(id => ({ id }));
        content.replaceChildren(node("p", t("Tasks: {tasks} · Reports: {packets} · Messages: {messages}",
          { tasks: tasks.length, packets: packets.length, messages: plan.messageIds.length })));
        const list = node("ul");
        for (const record of [...tasks, ...packets]) list.append(node("li", record.title ? record.title + " · " + record.id : record.id));
        content.append(list);
        if (plan.blockers?.length) {
          content.append(node("p", t("This work cannot be deleted yet.")));
          for (const blocker of plan.blockers) content.append(node("p",
            t(blockerText[blocker.code] ?? "Record identity needs investigation") + " · " + blocker.id, "form-error"));
        }
        feedback.textContent = plan.state === "cleanup_pending" ? t("Records removed; local file cleanup is incomplete. Retry cleanup.") : "";
      } catch (error) {
        if (!view.live) return;
        if (error.code === "work_deleted") { dialog.close(); await onDeleted(); return; }
        view.plan = null;
        feedback.textContent = t("Unable to load the deletion preview.");
      } finally { view.busy = false; if (view.live) paint(); }
    }
    async function submit() {
      if (view.busy || readOnly() || !view.plan || view.plan.blockers?.length) return;
      view.request ??= { target: item.target, token: view.plan.token, requestId: crypto.randomUUID(), confirmation: "DELETE_WORK" };
      view.busy = true; paint(); feedback.textContent = t("Loading...");
      try {
        const result = await deleteWork(view.request, item.project);
        if (result.state === "deleted") { dialog.close(); await onDeleted(); return; }
        view.plan.state = "cleanup_pending";
        feedback.textContent = t("Records removed; local file cleanup is incomplete. Retry cleanup.");
      } catch (error) {
        view.uncertain = true;
        feedback.textContent = t(["work_delete_preview_changed", "work_delete_blocked"].includes(error.code)
          ? "The work changed. Review a fresh preview before deleting."
          : "Deletion is not confirmed. Retry the same request to check its result.");
      } finally { view.busy = false; if (view.live) paint(); }
    }
    dialog.addEventListener("cancel", event => { if (view.busy) event.preventDefault(); });
    dialog.addEventListener("close", () => {
      view.live = false; dialog.remove();
      if (current === view) current = null;
      if (trigger?.isConnected) trigger.focus();
    });
    document.body.append(dialog); dialog.showModal(); load();
  }
  function renderPending(container, items) {
    const signature = JSON.stringify([items, readOnly(), t("Retry deletion cleanup")]);
    if (signature === pendingSignature) return;
    pendingSignature = signature;
    container.hidden = !items.length;
    container.replaceChildren();
    if (!items.length) return;
    container.append(node("p", t("Some work deletions need file cleanup.")));
    for (const item of items) {
      const retry = button("Retry deletion cleanup", () => open({ ...item, title: item.target.id }, retry));
      retry.disabled = readOnly();
      container.append(node("p", item.project + " · " + item.target.id), retry);
    }
  }
  return { open, renderPending };
}
