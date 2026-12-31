import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { recoverySettingsParts, recoverySettingsSummary, recoveryTranslations } from "../web/recovery-guard.js";

const read = file => readFile(new URL(`../web/${file}`, import.meta.url), "utf8");
const [html, app, cli, layout, lunar, guard] = await Promise.all([
  "index.html", "app.js", "cli-controls.js", "layout.css", "lunar.css", "recovery-guard.css",
].map(read));
// Use the panel's translator without starting the dashboard or loading its client.
const zh = vm.runInNewContext(app.slice(app.indexOf("const translations = {"), app.indexOf("const locale =")) + "\nt;", {
  language: "zh", recoveryTranslations, appTranslations: {}, geminiWebTranslations: {}, incidentTranslations: {}, workDeletionTranslations: {},
  conversationTranslations: {}, diagnosticTranslations: {}, nativeApprovalTranslations: {},
});

test("settings headings convey scope without intros; sharing and routing warnings remain bilingual", () => {
  const settings = html.slice(html.indexOf('id="workspace-settings"'), html.indexOf('<footer class="page-footer"'));
  const beforeSharing = settings.slice(0, settings.indexOf('id="session-access-settings"'));
  assert.doesNotMatch(beforeSharing, /settings-intro/);
  for (const [tab, title, translated] of [["Clients", "External collaborators", "外部协作窗口"],
    ["Workers", "Default channels for background tasks", "后台任务默认渠道"]]) {
    assert.ok(beforeSharing.includes(`data-i18n="${title}">${title}</h3>`));
    assert.ok(app.includes(`"${tab}", "${title}"`));
    assert.equal(zh(title), translated);
  }
  for (const [message, warning] of [["Open CLI windows keep their own channels. App channels are managed in CC Switch.", /各自渠道.*CC Switch/],
    ["All connected windows can read shared chats across projects. Messages may contain sensitive information.", /跨项目.*敏感信息/]]) {
    assert.ok(settings.includes(`data-i18n="${message}"`));
    assert.match(zh(message), warning);
  }
});

test("existing window hints keep launch timing, diagnostic privacy and limits without new-window advice", () => {
  const hint = cli.match(/card\.compactionHint\.dataset\.i18n = "([^"]+)"/)[1];
  for (const text of [hint, zh(hint)]) {
    assert.doesNotMatch(text, /200,000/);
    assert.match(text, /100,000–1,000,000.*Codex.*Claude/);
  }
  assert.match(cli, /card\.channelHint\.textContent = t\(liveChannel\s*\? "Applies to the next request\.[^"]+"\s*: "Applies on resume\."/);
  assert.equal(zh("Applies on resume."), "继续会话时生效。");
  const privacy = cli.match(/card\.diagnosticsHint\.dataset\.i18n = canRecord\s*\? "([^"]+)"/)[1];
  assert.match(privacy, /^Records .*without keys, prompts, answers or reasoning text\.$/);
  assert.match(zh(privacy), /不含密钥、提示词、回答或推理文本/);
});

test("guard rows omit the adjacent channel name, but standalone summaries still identify its rule", () => {
  const row = { channel: { name: "Relay A" }, channelRule: { id: "rule" }, settingsSource: "custom",
    effectiveSettings: { intervalSeconds: 180, maxMinutes: 30 } };
  const en = (key, values = {}) => key.replace(/\{(\w+)\}/g, (_, name) => values[name]);
  for (const [t, source] of [[en, "Custom settings + Channel rules"], [zh, "单独设置 + 渠道规则"]]) {
    const parts = recoverySettingsParts(row, t, { channelShown: true });
    assert.equal(parts[0], source);
    assert.match(parts[1], /3/);
    assert.match(parts[2], /30/);
    assert.match(recoverySettingsSummary(row, t), /Relay A/);
  }
});

// Stylesheet contracts, not browser measurements. The topbar theme loads last.
test("narrow settings and guard controls reflow rather than shrinking their labels", () => {
  assert.match(layout, /@media \(max-width: 600px\)\s*\{[^@]*\.terminal-settings-primary\s*\{\s*grid-template-columns: minmax\(0, 1fr\)/);
  for (const group of ["modes", "custom-row", "footer"])
    assert.match(lunar, new RegExp(`\\.app-compact-${group}\\s*\\{[^}]*flex-wrap:\\s*wrap`));
  assert.match(lunar, /\.gp-row\[data-window\]\s*\{[^}]*grid-template-columns: minmax\(0,1fr\) 90px 40px auto/);
  assert.match(guard, /@media\(max-width:560px\)\{[^@]*\.gp-fallback-row\{grid-template-columns:24px repeat\(3,minmax\(0,1fr\)\)/);
  assert.match(guard, /\.gp-fallback-row>button:first-of-type\{grid-column:1 \/ 3\}/);
});
