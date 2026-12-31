import { connectTask, isGemini } from './gemini-web-connection.mjs';
import { readWebJob } from './gemini-web-extension.mjs';

async function showTaskSettings(id) {
  const { cliLinkSetup: selected } = await chrome.storage.session.get('cliLinkSetup');
  const job = selected?.id === id && readWebJob(selected.job);
  const dialog = document.createElement('dialog');
  dialog.className = 'link-dialog';
  dialog.setAttribute('aria-label', '连接 Gemini 任务');
  const host = document.createElement('div');
  dialog.append(host);
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `<link rel="stylesheet" href="../cli-link/lunar.css">
    <link rel="stylesheet" href="../cli-link/popup.css">
    <div class="link-sky"><main class="link-panel setup">
      <h1><img width="24" height="24" src="../cli-link/assets/link.svg" alt="">连接 Gemini 任务</h1>
      <div id="task"></div>
      <p id="message" role="status">此浏览器用户的所有标签页都将切换到草稿工具。原配置保留，可在 MCP 设置中切回。</p>
      <div class="row">
        <button class="link-button" id="cancel">取消</button>
        <button class="link-button primary" id="connect">确认连接</button>
      </div>
    </main></div>`;
  const part = key => root.getElementById(key);
  const confirm = part('connect'), cancel = part('cancel');
  const show = text => { part('message').textContent = text; };
  const close = () => { dialog.close(); dialog.remove(); history.replaceState(null, '', location.pathname + '#mcp'); };
  cancel.onclick = close;
  dialog.oncancel = event => { event.preventDefault(); if (!cancel.disabled) close(); };
  document.body.append(dialog);
  dialog.showModal();
  const expired = () => {
    confirm.hidden = true;
    cancel.textContent = '打开设置';
    show('任务已过期或已更换。请回到 Gemini 重新选择任务文件。');
  };
  if (!job) return expired();
  part('task').textContent = job.profileId + ' · ' + job.taskId;
  confirm.onclick = async () => {
    if (confirm.disabled) return;
    confirm.disabled = cancel.disabled = true;
    try {
      if (!readWebJob(job)) return expired();
      confirm.textContent = '连接中…';
      const state = await connectTask(chrome, selected);
      if (state !== 'ready') throw Error(state);
      const tab = await chrome.tabs.get(selected.tabId);
      if (!isGemini(tab)) throw Error('tab');
      await chrome.tabs.update(tab.id, { active: true });
      // Reopening is optional. The toolbar restores the same job without consent.
      try { await chrome.action.openPopup({ windowId: tab.windowId }); } catch {}
      window.close();
    } catch (error) {
      if (error.message === 'expired') return expired();
      show(({ busy: '有工具正在运行，请稍后重试。', tools: '工具与任务不符，请在 MCP 设置中核对。',
        tab: '原标签页已关闭或跳转。请回到 Gemini 重新选择文件。' })[error.message]
        || '连接未确认。请检查本机任务服务是否仍在运行。');
      cancel.textContent = '打开设置';
      confirm.hidden = error.message === 'tab';
      confirm.textContent = '重新连接';
    } finally { confirm.disabled = cancel.disabled = false; }
  };
}

const route = /^#cli-link-([a-f0-9-]{36})$/.exec(location.hash);
if (route) void showTaskSettings(route[1]);
