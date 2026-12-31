import { readWebJob } from './gemini-web-extension.mjs';
import { checkConnection, isGemini, mcp, openSetup } from './gemini-web-connection.mjs';

const element = id => document.getElementById(id);
const manifest = chrome.runtime.getManifest();
const guided = manifest.options_page === 'options/index.html' && manifest.version === '0.3.7';
element('version').textContent = manifest.version_name || manifest.version;
let job, selection = 0, checking = 0, expiry, sending = false, ready = false, attempted = false;
const labels = { submitted: '已发送。', cancelled: '发送前已取消。',
  held: '未发送。请核对空白对话、MCP 连接及工具，再选择任务。', busy: '当前对话已有发送操作。',
  unconfirmed: '结果未确认，请核对网页和本地回执，不要重复发送。' };

function details(open) {
  element('advanced').hidden = !open;
  element('more').setAttribute('aria-expanded', String(open));
}
function updateSendButton() {
  element('account').disabled = !ready || attempted;
  element('send').disabled = !ready || sending || attempted || !job?.firstSend || !element('account').checked;
}
function reset() {
  clearTimeout(expiry);
  selection++;
  checking++;
  job = null;
  ready = attempted = false;
  element('job').hidden = true;
  element('chooser').hidden = false;
  element('refresh').hidden = element('copy-url').hidden = true;
  element('identity').textContent = '';
  element('expiry').textContent = element('status').textContent = '';
  element('account').checked = false;
  element('request').value = '';
  details(false);
  updateSendButton();
}
function expire() {
  reset();
  element('status').textContent = '任务已过期。请重新生成任务文件。';
}
async function refresh() {
  if (!job) return;
  const revision = ++checking;
  ready = false;
  element('setup').hidden = true;
  element('connection').className = '';
  element('connection').textContent = '检查连接中…';
  element('hint').textContent = '';
  updateSendButton();
  const state = await checkConnection(chrome, job).catch(() => 'offline');
  if (revision !== checking) return;
  if (state === 'expired') return expire();
  ready = state === 'ready';
  element('first-send').hidden = !job.firstSend || !ready;
  element('manual').hidden = job.firstSend || !ready;
  const count = job.format === 'html' ? 3 : 2;
  element('connection').className = ready ? 'ready' : '';
  element('connection').textContent = ready ? '已连接'
    : state === 'tools' ? '工具列表不匹配' : state === 'offline' ? '连接已断开' : '待连接';
  element('setup').hidden = ready || !guided || state === 'tools';
  if (!ready) element('account').checked = false;
  if (ready && !job.firstSend) element('hint').textContent = '在 MCP 中直接插入工具说明，再粘贴任务。';
  if (!ready && (state === 'tools' || !guided)) {
    details(true);
    element('hint').textContent = state === 'tools' ? '请只启用任务所需的 ' + count + ' 个工具，再重新检查。'
      : '复制地址，在 MCP 设置中新建 Streamable HTTP 配置，粘贴地址并切换。';
  }
  updateSendButton();
  return ready;
}
async function show(value) {
  job = readWebJob(value);
  if (!job) throw Error('invalid');
  element('identity').textContent = job.profileId + ' · ' + job.taskId;
  element('account-prompt').textContent = '我已用对应的个人 Pro 账号登录';
  element('refresh').hidden = element('copy-url').hidden = false;
  element('manual').hidden = true;
  element('first-send').hidden = true;
  if (!job.firstSend) element('request').value = '调用 cli_link_take 一次，ticket 为 ' + job.ticket + '。依照 brief 完成后，'
    + (job.format === 'html' ? '依次调用 cli_link_write_html 和 cli_link_read_submit 各一次' : '调用 cli_link_submit 一次，code 为完整 JavaScript 源码')
    + '，沿用 receipt。';
  element('chooser').hidden = true;
  element('job').hidden = false;
  const end = new Date(job.expiresAt);
  element('expiry').textContent = end.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) + ' 到期';
  expiry = setTimeout(expire, Math.min(2147483647, end.getTime() - Date.now()));
  await refresh();
}
async function restore() {
  const { cliLinkWebLastResult: last, cliLinkSetup: setup } = await chrome.storage.session.get(['cliLinkWebLastResult', 'cliLinkSetup']);
  if (selection) return;
  if (setup && readWebJob(setup.job)) {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (selection) return;
    if (isGemini(tab) && tab.id === setup.tabId) {
      reset();
      await show(setup.job);
      return;
    }
  }
  if (last) element('status').textContent = last.profileId + ' · ' + last.taskId + '：' + (labels[last.state] || '请核对本地回执。');
}
void restore().catch(() => {});
element('more').addEventListener('click', () => details(element('advanced').hidden));
for (const id of ['chooser', 'change']) element(id).addEventListener('click', () => element('job-file').click());
element('job-file').addEventListener('change', async event => {
  reset();
  const selected = selection;
  const file = event.target.files[0];
  event.target.value = '';
  try {
    await chrome.storage.session.remove('cliLinkSetup');
    if (!file || file.size > 8192) throw Error('invalid');
    const text = await file.text();
    if (selected === selection) await show(JSON.parse(text));
  } catch { if (selected === selection) element('status').textContent = '任务文件无效或已过期。'; }
});
element('setup').addEventListener('click', async () => {
  if (!job || !readWebJob(job)) return expire();
  const selected = selection;
  element('setup').disabled = true;
  try { await openSetup(chrome, job, () => selected === selection); }
  catch (error) {
    if (selected !== selection) return;
    if (error.message !== 'tab') details(true);
    element('status').textContent = error.message === 'tab'
      ? '请在个人 Gemini 标签页中打开扩展。' : '请复制地址，在 MCP 设置中手动连接。';
  } finally { element('setup').disabled = false; }
});
element('settings').addEventListener('click', async () => {
  try { await mcp(chrome, 'open-options'); }
  catch { await chrome.runtime.openOptionsPage(); }
});
element('refresh').addEventListener('click', () => {
  if (!attempted) element('status').textContent = '';
  return refresh();
});
async function copy(value) {
  const selected = selection;
  try { await navigator.clipboard.writeText(value); if (selected === selection) element('status').textContent = '已复制。'; }
  catch { if (selected === selection) element('status').textContent = '未能复制，请检查剪贴板权限。'; }
}
element('copy-url').addEventListener('click', () => { if (job) return copy(job.serverUrl); });
element('copy-request').addEventListener('click', () => { if (job && !job.firstSend) return copy(element('request').value); });
element('account').addEventListener('change', updateSendButton);
element('send').addEventListener('click', async () => {
  if (!ready || attempted || sending || !job?.firstSend || !element('account').checked || !readWebJob(job)) return;
  const selected = selection, selectedJob = job;
  sending = true;
  updateSendButton();
  element('status').textContent = '正在核对当前对话…';
  try {
    if (!await refresh() || selected !== selection || !element('account').checked) {
      if (selected === selection) element('status').textContent = '连接已变化，请重新确认。';
      return;
    }
    attempted = true;
    await chrome.storage.session.remove('cliLinkSetup');
    if (selected !== selection || !readWebJob(selectedJob)) return;
    const result = await chrome.runtime.sendMessage({ type: 'cli-link:send-first-draft', job: selectedJob, accountConfirmed: true });
    if (selected !== selection) return;
    if (result?.state === 'started') return window.close();
    element('status').textContent = labels[result?.state] || labels.unconfirmed;
  } catch { if (selected === selection) element('status').textContent = labels.unconfirmed; }
  finally { sending = false; updateSendButton(); }
});
