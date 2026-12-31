import { registerFirstSendRuntime } from './gemini-web-extension.mjs';
import { registerGeminiLink } from './link.mjs';
import { isGemini } from './gemini-web-connection.mjs';
registerGeminiLink(chrome, isGemini);
registerFirstSendRuntime();
chrome.alarms?.onAlarm.addListener(async alarm => {
  if (alarm.name !== 'cli-link:expire-setup') return;
  const { cliLinkSetup } = await chrome.storage.session.get('cliLinkSetup');
  if (cliLinkSetup && Date.parse(cliLinkSetup.job.expiresAt) <= Date.now())
    await chrome.storage.session.remove('cliLinkSetup');
});
