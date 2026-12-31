chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type === 'cli-link:panel' && sender.id === chrome.runtime.id) {
    const panel = window.activeSidebarManager;
    if (!panel) return respond(false);
    (panel.getIsVisible() ? panel.hide() : panel.show()).then(() => respond(true), () => respond(false));
    return true;
  }
  if (message?.type !== 'cli-link:request-first-draft' || sender.id !== chrome.runtime.id) return;
  const focused = document.hasFocus() ? Promise.resolve(true) : new Promise(resolve => {
    const finish = () => { clearTimeout(timer); window.removeEventListener('focus', finish); resolve(document.hasFocus()); };
    const timer = setTimeout(finish, 2000);
    window.addEventListener('focus', finish);
  });
  focused.then(async ready => ready ? (await import(chrome.runtime.getURL('cli-link/gemini-web-first-send.mjs'))).connectFirstSend() : 'held')
    .then(state => respond({ state }), () => respond({ state: 'held' }));
  return true;
});
