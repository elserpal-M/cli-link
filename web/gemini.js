const [, extension, challenge] = /^#([a-p]{32})\.([a-f0-9]{64})$/.exec(location.hash) || [];
const selector = document.querySelector('select'), status = document.querySelector('[role="status"]');
const connect = document.querySelector('#connect'), cancel = document.querySelector('#cancel');
cancel.onclick = () => location.replace('#cancel');
if (location.pathname === '/') {
  document.title = 'CLI Link';
  document.querySelector('label').remove();
  selector.remove();
  connect.parentElement.remove();
  status.textContent = '保持此页打开。在同一浏览器打开 Gemini，点 CLI Link 图标，开启「联动」。';
} else {
  prepare().catch(() => {
    status.textContent = '请从 Gemini 的 CLI Link 开关连接可用的本机面板。';
  });
}
async function prepare() {
  if (!extension) throw Error();
  const [session, list] = await Promise.all(['/api/session', '/api/gemini/projects']
    .map(url => fetch(url, { cache: 'no-store' }).then(r => r.json())));
  if (session.readOnly || !session.controlToken) throw Error();
  for (const name of list.projects) selector.add(new Option(name, name));
  selector.value = list.defaultProject;
  selector.disabled = connect.disabled = false;
  connect.onclick = async () => {
    selector.disabled = cancel.disabled = connect.disabled = true;
    try {
      const response = await fetch('/api/gemini/approve', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Bridge-Token': session.controlToken },
        body: JSON.stringify({ project: selector.value, extension, challenge })
      });
      if (!response.ok || !(await response.json()).approved) throw Error();
      status.textContent = '正在返回 Gemini…';
      location.replace('#connected');
    } catch {
      cancel.disabled = false;
      status.textContent = '未能连接。请回到 Gemini 重新开启联动。';
    }
  };
}
