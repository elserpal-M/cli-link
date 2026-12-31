// Exercise the delivered frontend in a headless Windows browser. All API traffic
// is provided by the local demo; never point this runner at a production panel.
import assert from "node:assert/strict";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [receiptPath, output, playwrightPath, executablePath] = process.argv.slice(2);
if (![receiptPath, output, playwrightPath, executablePath].every(value => value && path.isAbsolute(value)))
  throw new Error("Usage: node scripts/verify-ui-preview.mjs <receipt> <output directory> <playwright-core index.mjs> <browser.exe>");
const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
assert.equal(receipt.mode, "local-demo");
assert.equal(new URL(receipt.url).hostname, "127.0.0.1");
await mkdir(output, { recursive: true });
const { chromium } = await import(pathToFileURL(playwrightPath));
const browser = await chromium.launch({ executablePath, headless: true });
const context = await browser.newContext({
  viewport: { width: 1485, height: 770 }, locale: "zh-CN", colorScheme: "light", reducedMotion: "reduce", serviceWorkers: "block",
});
await context.route("**/*", route => {
  const request = route.request(), url = new URL(request.url());
  return request.method() === "GET" && url.origin === receipt.url && !url.pathname.startsWith("/api/") ? route.continue() : route.abort();
});
await context.addInitScript(() => { localStorage.clear(); sessionStorage.clear(); localStorage.setItem("agent-bridge-language", "zh"); });
const page = await context.newPage();
page.setDefaultTimeout(7000);
const errors = [], requests = [], checks = [], screenshots = [], layouts = [];
page.on("pageerror", error => errors.push(error.message));
page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
page.on("request", request => requests.push({ url: request.url(), method: request.method() }));
page.on("dialog", dialog => dialog.accept());
const check = (name, value) => { assert.ok(value, name); checks.push(name); };
const image = async name => { const file = path.join(output, name + ".png"); await page.screenshot({ path: file }); screenshots.push(file); };
const client = name => page.locator(`#client-switch [data-client="${name}"]`);
const rows = () => page.locator("#terminal-cards .terminal-window-row:visible");
const separateGlass = (records, blur) => records.evaluateAll((nodes, radius) => {
  if (!nodes.length) return false;
  const list = getComputedStyle(nodes[0].parentElement);
  return list.backdropFilter === "none" && list.backgroundImage === "none" && list.backgroundColor === "rgba(0, 0, 0, 0)" &&
    nodes.every(node => {
      const pane = getComputedStyle(node, "::before");
      return pane.backdropFilter.includes(`blur(${radius}px)`) && pane.boxShadow !== "none" && pane.borderRadius !== "0px";
    });
}, blur);
const windowRow = id => page.locator(`[data-terminal-id="demo-window-${id}"]`);
const until = async predicate => page.waitForFunction(predicate);
const setTheme = async theme => {
  const root = page.locator("html");
  if (await root.getAttribute("data-theme") !== theme) await page.locator("#theme-toggle").click();
  assert.equal(await root.getAttribute("data-theme"), theme);
};
const fits = selector => page.locator(selector).evaluate(node => {
  const rect = node.getBoundingClientRect();
  return rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight && node.scrollWidth <= node.clientWidth + 1;
});
const fresh = async () => {
  await page.goto(receipt.url, { waitUntil: "networkidle" });
  await page.locator("#new-window").waitFor();
  await client("codex").click();
  await page.locator("#global-search").fill("");
  await setTheme("light");
  await windowRow(1).waitFor({ state: "visible" });
};
let fonts, failure;
try {
  await fresh();
  check("real frontend has seven initial Codex windows", await rows().count() === 7);
  check("window tools share one glass layer", await page.evaluate(() => {
    const controls = ["#global-search-form", "#new-window", "#join-window"].map(id => document.querySelector(id));
    const filter = getComputedStyle(controls[0]).backdropFilter;
    return filter !== "none" && controls.every(node => getComputedStyle(node).backdropFilter === filter &&
      getComputedStyle(node, "::before").backdropFilter === "none");
  }));
  const cdp = await context.newCDPSession(page);
  await cdp.send("DOM.enable"); await cdp.send("CSS.enable");
  const { root } = await cdp.send("DOM.getDocument");
  await page.evaluate(() => document.fonts.ready);
  const titleFonts = async id => {
    const selector = `[data-terminal-id="demo-window-${id}"] .terminal-row-hit`;
    const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector });
    return (await cdp.send("CSS.getPlatformFontsForNode", { nodeId })).fonts;
  };
  fonts = { platform: await titleFonts(1), mixed: await titleFonts(4),
    computed: await page.locator(".terminal-row-hit").first().evaluate(node => ({ family: getComputedStyle(node).fontFamily, size: getComputedStyle(node).fontSize, weight: getComputedStyle(node).fontWeight })) };
  check("Chinese titles use local Windows glyphs at 19px", fonts.computed.size === "19px" && fonts.platform.some(font => !font.isCustomFont && font.glyphCount));
  check("Mixed titles use the bundled Inter and local Chinese glyphs", fonts.mixed.some(font => font.familyName === "Inter" && font.isCustomFont)
    && fonts.mixed.some(font => !font.isCustomFont && font.glyphCount));

  for (const [width, height, dark] of [[1485,770,false], [1485,770,true], [2048,1051,false], [2048,1051,true], [900,800,false], [680,820,false]]) {
    await page.setViewportSize({ width, height });
    await setTheme(dark ? "dark" : "light");
    const layout = await page.evaluate(() => {
      const records = [...document.querySelectorAll("#terminal-cards .terminal-window-row")].filter(node => node.getClientRects().length);
      return { viewport: [innerWidth, innerHeight], pageWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth,
        completeRows: records.filter(node => node.getBoundingClientRect().top >= 0 && node.getBoundingClientRect().bottom <= innerHeight).length,
        rows: records.map(node => {
          const rect = selector => { const r = node.querySelector(selector)?.getBoundingClientRect(); return r ? { x: r.x, right: r.right, y: r.y, bottom: r.bottom, width: r.width } : null; };
          return { lead: rect(".terminal-row-lead"), status: rect(".terminal-row-status"), statusText: rect(".terminal-window-status"), route: rect(".terminal-row-route"), time: rect(".terminal-row-time"), action: rect(".terminal-row-open") };
        }) };
    });
    layouts.push({ ...layout, theme: dark ? "dark" : "light" });
    check(`${width} ${dark ? "dark" : "light"}: only individual windows blur the backdrop`, await separateGlass(rows(), dark ? 2 : 1));
    check(`${width}: no horizontal page overflow`, layout.pageWidth <= layout.clientWidth);
    check(`${width}: all seven sample cards remain available`, layout.rows.length === 7);
    if (width === 1485) check("1485×770 displays at least six complete windows", layout.completeRows >= 6);
    if (width >= 1040) {
      check(`${width}: time is centered above the action`, layout.rows.every(({ time, action }) =>
        time.bottom <= action.y && Math.abs(time.x + time.right - action.x - action.right) < 2));
      check(`${width}: title, channel and status columns do not overlap`, layout.rows.every(row => row.lead.right <= row.route.x && row.route.right <= row.status.x));
    } else {
      check(`${width}: stacked title, status, channel and actions stay separate`, layout.rows.every(row =>
        row.lead.right <= row.time.x && row.lead.bottom <= row.route.y && row.status.right <= row.route.x &&
        row.time.bottom <= row.action.y && row.route.right <= row.action.x));
    }
    await image(`windows-${width}-${dark ? "dark" : "light"}`);
  }
  const options = page.locator("#window-view-options");
  const openOptions = () => options.locator("summary").click();
  const glassValues = () => page.locator("#window-appearance input[type=range]").evaluateAll(inputs => inputs.map(input => input.value).join("/"));
  check("client names fit their buttons in a split window", await page.locator("#client-switch > button").evaluateAll(buttons =>
    buttons.every(button => button.scrollWidth <= button.clientWidth + 1)));
  await page.setViewportSize({ width: 405, height: 900 });
  check("the 405px window keeps the first result above 285px and all five clients in view", await page.evaluate(() => {
    const strip = document.querySelector("#client-switch");
    return strip.scrollWidth <= strip.clientWidth + 1 && document.querySelector(".terminal-window-row").getBoundingClientRect().top < 285;
  }));
  check("compact controls keep their accessible names", await page.getByRole("button", { name: "接入已有窗口", exact: true }).isVisible() &&
    await page.getByRole("button", { name: "批量整理", exact: true }).isVisible());
  const organize = page.locator("#terminal-select");
  await organize.focus();
  await page.keyboard.press("Enter");
  check("the batch icon stays in place when the label changes", await organize.getAttribute("aria-pressed") === "true" &&
    await organize.locator("svg").isVisible() && await organize.getAttribute("title") === await organize.textContent());
  await page.keyboard.press("Enter");
  check("the keyboard can exit batch selection", await organize.getAttribute("aria-pressed") === "false");
  await page.setViewportSize({ width: 420, height: 440 });
  await openOptions();
  await page.waitForFunction(() => {
    const bounds = document.querySelector(".window-view-panel").getBoundingClientRect();
    return bounds.top >= 0 && bounds.bottom <= innerHeight + 1;
  });
  check("short windows can scroll to the final display option", await page.locator(".window-view-panel").evaluate(node => {
    node.scrollTop = node.scrollHeight;
    const bottom = node.lastElementChild.getBoundingClientRect().bottom;
    node.scrollTop = 0;
    return bottom <= innerHeight && getComputedStyle(node).overflowY === "auto";
  }));
  await page.keyboard.press("Escape");
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.setViewportSize({ width: 320, height: 810 });
  await openOptions();
  check("narrow window preferences fit inside the page", await page.locator(".window-view-panel").evaluate(node => {
    const bounds = node.getBoundingClientRect();
    return bounds.left >= 0 && bounds.right <= document.documentElement.clientWidth && node.scrollWidth <= node.clientWidth + 1;
  }));
  await options.locator('input[value="cards"]').check();
  await page.locator("#window-transparency").press("Home");
  await page.locator("#window-blur").press("End");
  check("the light sliders preview immediately and keep their menu open", await glassValues() === "0/20" &&
    await options.evaluate(node => node.open) && await separateGlass(rows(), 20));
  await page.keyboard.press("Escape");
  check("Escape returns focus to the display options", await options.locator("summary").evaluate(node => document.activeElement === node));
  await setTheme("dark");
  check("dark retains its own default glass settings", await glassValues() === "84/2");
  check("dark cards keep their own glass", await separateGlass(rows(), 2));
  await page.setViewportSize({ width: 1485, height: 770 });
  check("cards place windows side by side without changing their order", await rows().evaluateAll(nodes => {
    const [first, second] = nodes.map(node => node.getBoundingClientRect());
    return nodes.length === 7 && first.top === second.top && first.right < second.left && nodes[0].dataset.terminalId === "demo-window-1";
  }));
  await image("window-cards-dark");
  await setTheme("light");
  check("switching back restores light glass values", await glassValues() === "0/20");
  await openOptions();
  await page.locator("#reset-window-style").click();
  check("reset returns to the original list and glass", await glassValues() === "100/1" && await options.locator('input[value="list"]').isChecked() && await separateGlass(rows(), 1));
  await page.keyboard.press("Escape");
  await page.locator("#new-window").click();
  check("new window opens with the selected client", await page.locator('#terminal-create-form select[name="agentType"]').inputValue() === "codex");
  check("new form has compatible channels", await page.locator('#terminal-create-form select[name="channelId"] option').count() >= 3);
  check("advanced startup fields start collapsed", !(await page.locator("#create-window-dialog .terminal-more").getAttribute("open")));
  await image("new-window-1485");
  await page.locator("#terminal-directory-picker").click();
  await until(() => document.querySelector("#terminal-cwd").value === "D:/Projects/CLI Link");
  check("directory picker stays in the local demo", await page.locator("#terminal-cwd").inputValue() === "D:/Projects/CLI Link");
  await page.locator("#create-window-dialog .terminal-more > summary").click();
  await page.locator('#terminal-create-form input[name="title"]').fill("验证：新建窗口的中文标题与 mixed text");
  await page.locator('#terminal-create-form button[type="submit"]').click();
  await until(() => [...document.querySelectorAll(".terminal-row-hit")].some(node => node.textContent.includes("验证：新建窗口")));
  check("new window form creates only a sample row", true);
  await page.locator("#create-window-dialog > .sheet-head button").click();
  await page.locator("#join-window").click();
  await until(() => document.querySelector("#terminal-connection-text").value.length > 0);
  check("join form offers readable sample instructions", (await page.locator("#terminal-connection-text").inputValue()).includes("本预览"));
  await image("join-window-1485");
  await page.keyboard.press("Escape");

  await fresh();
  await page.keyboard.press("Control+k");
  check("Ctrl+K focuses scoped search", await page.locator("#global-search").evaluate(node => node === document.activeElement));
  await page.locator("#global-search").fill("TypeScript");
  check("Codex search excludes CC windows", await rows().count() === 0);
  await client("claude").click();
  check("client switch applies the same query to CC", await rows().count() === 1 && (await rows().innerText()).includes("TypeScript"));
  await page.locator("#global-search").fill("Claude");
  await page.keyboard.press("Enter");
  await page.locator("#conversation-workspace .conversation-row").first().waitFor();
  check("Enter searches older conversations in the selected client", (await page.locator("#conversation-workspace").innerText()).includes("Claude：导出格式"));
  await image("history-1485");
  const history = page.locator("#conversation-workspace .conversation-row").first();
  await history.locator('[data-action="preview"]').click();
  await page.locator(".conversation-drawer .bubble").first().waitFor();
  check("saved conversation opens its real chat drawer", await page.locator(".conversation-drawer .bubble").count() === 2 && await fits(".conversation-drawer"));
  await image("history-detail-1485");
  await page.locator('.conversation-drawer [data-action="close-preview"]').click();
  await history.locator('[data-action="archive"]').click();
  await until(() => document.querySelector("#conversation-workspace .conversation-row")?.dataset.state === "archived");
  check("history archive returns a confirmed result", (await page.locator(".conversation-result").innerText()).includes("1"));
  await history.locator('[data-action="restore"]').click();
  await until(() => document.querySelector("#conversation-workspace .conversation-row")?.dataset.state === "saved");
  check("history restore preserves the selected client", await client("claude").getAttribute("aria-pressed") === "true");
  await page.locator("#global-search").focus(); await page.keyboard.press("Escape");
  check("Escape clears only the search", await page.locator("#global-search").inputValue() === "");
  await client("desktop").click();
  await windowRow(1).waitFor({ state: "hidden" });
  check("Desktop has its own twelve sample windows", await rows().count() === 12 && (await rows().first().innerText()).includes("窗口层级与交互细节"));
  await image("desktop-1485");
  for (const [name, row, title, sheet] of [
    ["desktop", ".home-row", ".terminal-row-hit", "#desktop-window-detail"],
    ["antigravity-app", ".app-connection-row", ".app-connection-name", "#app-connection-detail"],
  ]) {
    await client(name).click();
    const titles = page.locator(`${row}:visible ${title}`);
    check(`${name} windows keep separate glass`, await separateGlass(page.locator(`${row}:visible`), 1));
    const selected = page.locator(`${row}.selected ${title}[aria-expanded=true]`);
    await titles.first().click();
    await page.locator(sheet + "[open]").waitFor();
    check(`${name} highlights the open window`, await selected.count() === 1);
    if (name === "desktop") {
      await titles.nth(1).click();
      check("pinned selection moves to the new Desktop row", await selected.count() === 1 &&
        await titles.first().getAttribute("aria-expanded") === "false" && await titles.nth(1).getAttribute("aria-expanded") === "true");
    } else {
      await page.locator("#global-search").fill("no-such-window");
      await titles.first().waitFor({ state: "detached" });
      await page.locator("#global-search").fill("");
      await selected.waitFor();
      check("agy App restores the selection after filtering", await selected.count() === 1);
    }
    await page.locator(sheet + " .terminal-sheet-close").click();
    await page.locator(row + ".selected").waitFor({ state: "detached" });
    check(`${name} clears the selection on close`, await page.locator(`${row} ${title}[aria-expanded=true]`).count() === 0);
    if (name === "antigravity-app") {
      await page.locator(row + " .terminal-row-menu").first().click();
      await page.getByRole("menuitem", { name: /^详(情|细信息)$/ }).click();
      await selected.waitFor();
      await openOptions();
      check("agy App offers the window layout without CLI dispatch or sorting", await options.locator("#window-appearance").isVisible() &&
        !await options.locator("#terminal-sort").isVisible() && !await options.locator("#dispatch-work").isVisible());
      await page.keyboard.press("Escape");
      await page.locator(".app-connection-tools > button").click();
      await page.locator(".app-connection-command").waitFor();
      check("connect replaces the selected App window and takes focus", await selected.count() === 0 &&
        await page.locator(sheet).evaluate(dialog => dialog.contains(document.activeElement) && !dialog.dataset.agentId));
      await page.keyboard.press("Escape");
      await page.locator(sheet).waitFor({ state: "hidden" });
    }
  }
  await client("codex").click();
  await page.locator("#open-task-records").click();
  check("task records are entered on demand", await page.locator("#view-title").innerText() === "任务记录");
  await page.locator("#items .item").first().click();
  await page.locator("#detail-dialog").waitFor({ state: "visible" });
  await page.locator("#detail-dialog-title").filter({ hasText: "检查列表筛选与键盘焦点" }).waitFor();
  check("task record opens the selected details", await fits("#detail-dialog") && await page.locator("#detail-dialog-title").innerText() === "检查列表筛选与键盘焦点");
  await page.keyboard.press("Escape");
  await page.locator("#back-to-windows").click();
  await page.locator("#show-workspace-settings").click();
  await page.locator("#settings-dialog").waitFor({ state: "visible" });
  check("connection settings remain reachable", await fits("#settings-dialog"));
  await image("settings-1485");
  await page.keyboard.press("Escape");

  await fresh();
  await windowRow(1).locator(".terminal-row-channel").click();
  await page.locator('[role="menuitemradio"]').first().waitFor();
  const choices = page.locator('[role="menuitemradio"]');
  check("channel menu lists two routing modes and three compatible routes", (await choices.allInnerTexts()).join("|") === "自动切换渠道|跟随 CCS 路由 · 已开启|东京 A|香港 B|本地网关");
  await image("channel-menu-1485");
  await choices.filter({ hasText: "东京 A" }).focus();
  await page.keyboard.press("ArrowDown"); await page.keyboard.press("Enter");
  await until(() => document.querySelector('[data-terminal-id="demo-window-1"] .terminal-row-channel-name').textContent === "香港 B");
  await windowRow(1).locator(".terminal-row-hit").click();
  await page.locator("#terminal-detail").waitFor({ state: "visible" });
  check("detail preserves the surrounding list at desktop width", await page.locator("body").getAttribute("data-docked-sheet") !== null);
  await page.locator("#terminal-detail .terminal-run-details summary").click();
  check("keyboard channel change preserves the window and default model", (await page.locator("#terminal-detail .terminal-run-details:visible").innerText()).includes("Codex CLI · 香港 B · CLI 默认模型"));
  await image("details-1485");
  await page.locator("#terminal-detail .terminal-sheet-close").click();

  await page.locator("#terminal-select").click();
  await windowRow(4).locator('input[type="checkbox"]').check();
  await image("batch-1485");
  await page.locator("#terminal-batch-archive").click();
  await windowRow(4).waitFor({ state: "hidden" });
  check("batch archive affects the chosen sample row", await windowRow(1).isVisible());
  await page.locator("#terminal-select").click();
  await page.locator("#window-view-options > summary").click();
  await page.locator("#terminal-show-archived").check();
  await page.keyboard.press("Escape");
  await windowRow(4).waitFor({ state: "visible" });
  check("archived windows remain discoverable", await windowRow(4).locator(".terminal-window-status").innerText() === "已归档");
  await page.locator("#terminal-select").click();
  await windowRow(4).locator('input[type="checkbox"]').check();
  await page.locator("#terminal-batch-restore").click();
  await until(() => document.querySelector('[data-terminal-id="demo-window-4"] .terminal-window-status').textContent === "已退出");
  check("batch restore returns the archived sample without reopening it", await windowRow(4).isVisible());
  await page.locator("#terminal-select").click();

  await page.locator("#open-recovery-guard").click();
  const guard = page.locator('input[data-guard-control="codex-cli:demo-chat-1"]');
  await guard.waitFor({ state: "attached" });
  const before = await guard.isChecked();
  const readGuards = () => page.locator('.gp-switch input[data-guard-control]').evaluateAll(nodes => nodes.map(node => [node.dataset.guardControl, node.checked]));
  const guardStates = await readGuards();
  await guard.focus();
  await page.keyboard.press("Space");
  await page.waitForFunction(value => {
    const input = document.querySelector('input[data-guard-control="codex-cli:demo-chat-1"]');
    return input && !input.disabled && input.checked !== value;
  }, before);
  await page.keyboard.press("Escape");
  await page.locator("#open-recovery-guard").click();
  await page.waitForFunction(value => document.querySelector('input[data-guard-control="codex-cli:demo-chat-1"]')?.checked === !value, before);
  const guardStatesAfter = await readGuards();
  check("keyboard guard change persists when reopened and leaves other conversations unchanged", guardStates.every(([id, enabled]) => guardStatesAfter.some(([other, checked]) => id === other && checked === (id === "codex-cli:demo-chat-1" ? !enabled : enabled))));
  await image("guard-1485");
  await page.keyboard.press("Escape");

  await fresh();
  await page.setViewportSize({ width: 680, height: 820 });
  await setTheme("dark");
  await page.locator("#new-window").click();
  check("new form fits a narrow dark window without horizontal scrolling", await fits("#create-window-dialog"));
  await image("new-window-680-dark");
  await page.keyboard.press("Escape");
  await windowRow(1).locator(".terminal-row-hit").click();
  check("narrow details use the available viewport", await fits("#terminal-detail"));
  await image("details-680-dark");
  await page.keyboard.press("Escape");
  await windowRow(1).locator(".terminal-row-channel").click();
  await page.locator('[role="menuitemradio"]').first().waitFor();
  check("channel menu fits a narrow window", await fits(".work-menu:visible"));
  await page.keyboard.press("Escape");

  await page.setViewportSize({ width: 320, height: 810 });
  await client("antigravity").focus();
  await page.keyboard.press("Enter");
  await until(() => document.querySelector('#client-switch [data-client="antigravity"]').ariaPressed === "true");
  check("reduced motion places the selection at once inside the visible strip", await page.locator("#client-switch").evaluate(track => {
    const lens = track.querySelector(".client-lens");
    const selected = track.querySelector('[aria-pressed="true"]').getBoundingClientRect();
    const glass = lens.getBoundingClientRect(), bounds = track.getBoundingClientRect();
    return track.scrollWidth <= track.clientWidth + 1 && !lens.getAnimations().length && selected.left >= bounds.left && selected.right <= bounds.right &&
      Math.abs(glass.left - selected.left) <= 1 && Math.abs(glass.width - selected.width) <= 1;
  }));

  check("browser made no network API or write requests", requests.every(request => request.method === "GET" && !new URL(request.url).pathname.startsWith("/api/")));
  check("browser made no external resource requests", requests.every(request => new URL(request.url).origin === receipt.url));
  check("no browser script or console errors", errors.length === 0);
} catch (error) {
  failure = error.stack;
  await image("verification-failure");
} finally {
  const result = { passed: !failure, checks, errors, failure, fonts, layouts, screenshots, requestCount: requests.length, requests };
  await writeFile(path.join(output, "browser-verification.json"), JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ passed: result.passed, checks: checks.length, failure, errors, fonts, screenshots }, null, 2));
  await browser.close();
}
if (failure) process.exitCode = 1;
