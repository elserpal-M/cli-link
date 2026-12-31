import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import vm from "node:vm";

const source = await readFile(new URL("../web/channel-diagnostics.js", import.meta.url), "utf8");
const appSource = await readFile(new URL("../web/app.js", import.meta.url), "utf8");

// Runs the real browser module against an inert DOM and fake endpoints. This covers states, wording,
// request payloads and text-only rendering. Browser layout and the real CC Switch, config.toml and
// local proxy are not exercised.
class Element {
  constructor(tag) { Object.assign(this, { tag, children: [], attributes: {}, textContent: "", hidden: false, disabled: false }); }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = []; this.append(...children); }
  setAttribute(key, value) { this.attributes[key] = value; }
}
const context = vm.createContext({ document: { createElement: tag => new Element(tag) }, URL, crypto: { randomUUID } });
vm.runInContext(`${source.replace(/^import .*$/gm, "").replace(/^export /gm, "")}
globalThis.api = { diagnosticTranslations, createChannelRoutes, intentText, writtenStates };`, context);
const { diagnosticTranslations: zh, createChannelRoutes, intentText, writtenStates } = context.api;
// app.js spreads diagnosticTranslations into its table; "Cancel" is the one shared entry used here.
const shared = { Cancel: "取消" };
const t = (text, values = {}) => {
  let value = zh[text] || shared[text] || text;
  for (const [key, item] of Object.entries(values)) value = value.replaceAll(`{${key}}`, String(item));
  return value;
};
const walk = item => [item, ...item.children.flatMap(walk)];
const json = value => JSON.parse(JSON.stringify(value));
const settle = () => new Promise(resolve => setImmediate(resolve));
const TOKEN = "a".repeat(64);
const unconfirmed = "结果未确认。请看刷新后的路由；重试同一请求是安全的。";
const again = "请看刷新后的路由再做一次，补完之前不要在 CC Switch 里切换渠道；已完成的部分不会重复写。";

function channel(overrides = {}) {
  return { id: "sample-a", name: "sample-a", kind: "source", sourceId: null, isCurrent: true, route: "relay", routeDetail: null,
    upstream: "https://api.provider.example", endpoints: { total: 1, relay: 1 }, clients: { desktop: "relay", manualCli: "relay", bridgeCli: "relay" },
    relay: { serviceId: "11111111-1111-4111-8111-111111111111", revision: 4, state: "running", replayCompatibility: true, replayCompatibilityVersion: 1,
      compatibilityClose: { allowed: false, reason: "route_in_use", references: { catalog: 1, activeConfig: true } } },
    restore: { allowed: true, reason: null, writes: ["catalog", "activeConfig"], kept: ["supports_websockets"] },
    reconnect: { allowed: false, reason: "already_routed", writes: [], kept: [] },
    routeRevision: "3f0c".padEnd(32, "0"), ...overrides };
}
// After a restore Desktop and manual CLI go direct while Bridge CLI still uses the proxy (§2.10).
const direct = (overrides = {}) => channel({ route: "direct", clients: { desktop: "direct", manualCli: "direct", bridgeCli: "relay" },
  restore: { allowed: false, reason: "not_routed", writes: [], kept: [] }, reconnect: { allowed: true, reason: null, writes: ["catalog", "activeConfig"], kept: [] },
  ...overrides });
const closable = { ...channel().relay, compatibilityClose: { allowed: true, reason: null, references: { catalog: 0, activeConfig: false } } };

// Each load() answers with the next queued value and then keeps repeating the last; an Error is thrown instead.
function mount({ id = "sample-a", data = [channel()], loads = [], write = async () => ({ outcome: "completed", reason: null }), close = async () => ({}), flags = {} } = {}) {
  const calls = { write: [], close: [], busy: [], after: 0, load: 0 };
  const queue = [Array.isArray(data) ? { readOnly: false, catalog: "available", activeConfig: "available", channels: data } : data, ...loads];
  const routes = createChannelRoutes({ t, isReadOnly: () => flags.readOnly === true, isBusy: () => flags.busy === true,
    load: async () => { calls.load++; const next = queue.length > 1 ? queue.shift() : queue[0]; if (next instanceof Error) throw next; return next; },
    write: async input => { calls.write.push(json(input)); return write(input); },
    configureCompatibility: async input => { calls.close.push(json(input)); return close(input); },
    onBusy: value => calls.busy.push(value), afterChange: () => { calls.after++; } });
  routes.select(id);
  return { routes, calls };
}
// The block's parts are appended in a fixed order: values, actions, hints, confirm box, status.
function view(routes) {
  const [values, actions, hints, confirm, status] = routes.element.children;
  const buttons = [...actions.children, ...confirm.children].filter(item => item.tag === "button");
  return {
    hidden: routes.element.hidden,
    pairs: Object.fromEntries(values.children.map(group => [group.children[0].textContent, walk(group.children[1]).map(item => item.textContent).join(" | ")])),
    actions: actions.children.map(item => item.textContent + (item.disabled ? " (disabled)" : "")),
    hints: hints.children.map(item => item.textContent),
    confirm: confirm.hidden ? null : confirm.children.filter(item => item.tag === "p").map(item => item.textContent),
    status: status.children.map(item => item.textContent),
    button: caption => buttons.find(item => item.textContent === caption),
    text: walk(routes.element).map(item => item.textContent).join("\n"),
  };
}
async function confirmAction(routes, action, confirm) {
  view(routes).button(action).onclick(); view(routes).button(confirm).onclick(); await settle();
}
const pairs = values => Object.fromEntries(["路由", "原地址", "Desktop 和手动 CLI", "CLI Link 窗口"].map((key, index) => [key, values[index]]));

test("route rows show the route, the original origin and where each client goes", async () => {
  const cases = [
    [channel({ routeDetail: "port_mismatch" }), ["经本地代理 | 地址里是旧的代理端口。", "https://api.provider.example", "经本地代理", "经本地代理"]],
    [direct({ routeDetail: "endpoint_leftover", clients: { desktop: "direct", manualCli: "direct", bridgeCli: "direct" } }),
      ["直连原地址 | 还有备选地址指向本地代理。", "https://api.provider.example", "直连原地址", "经窗口代理发往 CC Switch 地址"]],
    [channel({ route: "none", routeDetail: "local_proxy", upstream: null, relay: null, clients: { desktop: "other", manualCli: "other", bridgeCli: "unavailable" } }),
      ["未接入 | 本机的其他代理。", "未记录", "别的地址", "用不了 | 渠道缺 key，或不是 Responses 协议。"]],
    [channel({ route: "unknown", routeDetail: "foreign_relay", clients: { desktop: "not_selected", manualCli: "not_selected", bridgeCli: "relay" } }),
      ["无法判断 | 地址指向别的渠道的本地代理。", "https://api.provider.example", "不是当前渠道", "经本地代理"]],
    [channel({ route: "unknown", routeDetail: "unrecognized", clients: { desktop: "unknown", manualCli: "unknown", bridgeCli: "direct" } }),
      ["无法判断 | 设置读不了或不受支持。", "https://api.provider.example", "config.toml 或本渠道的本地代理设置读不了", "经窗口代理发往 CC Switch 地址"]],
    // Values outside the contract's closed enums, including prototype keys, are unclassified.
    [channel({ route: "sideways", routeDetail: "constructor", clients: { desktop: "toString", bridgeCli: "__proto__" } }), ["未分类 | 未分类", "https://api.provider.example", "未分类", "未分类"]],
    [channel({ route: undefined, clients: null }), ["未分类", "https://api.provider.example", "未分类", "未分类"]],
  ];
  for (const [row, expected] of cases) {
    const { routes } = mount({ data: [row] }); await routes.refresh();
    assert.deepEqual(view(routes).pairs, pairs(expected));
  }
  for (const [detail, text] of Object.entries({ copy_relay: "这个诊断副本走源渠道的本地代理。", no_base_url: "没有自定义地址。",
    orphan_relay: "地址是本地代理，但找不到对应设置。", upstream_changed: "地址既不是原地址，也不是本地代理。" })) {
    const { routes } = mount({ data: [channel({ routeDetail: detail })] }); await routes.refresh();
    assert.equal(view(routes).pairs.路由, `经本地代理 | ${text}`);
  }
});

test("the original address shows only an http(s) origin, never a path, token or credentials", async () => {
  for (const [upstream, shown] of [["https://api.provider.example", "https://api.provider.example"], [`https://user:pass@relay.example:8443/${TOKEN}/v1?key=1#x`, "https://relay.example:8443"],
    [`http://127.0.0.1:4319/${TOKEN}/v1`, "http://127.0.0.1:4319"], ["javascript:alert(1)", "未记录"], ["file:///C:/Users/me/.codex/config.toml", "未记录"],
    ["not a url", "未记录"], ["", "未记录"], [null, "未记录"], [42, "未记录"]]) {
    const { routes } = mount({ data: [channel({ upstream })] }); await routes.refresh();
    assert.equal(view(routes).pairs.原地址, shown);
    assert.doesNotMatch(view(routes).text, /pass|key=|\/v1|[0-9a-f]{64}/);
  }
});

test("each route offers only the actions that apply, and says why one cannot run now", async () => {
  const restore = "改回原地址", reconnect = "重新接入本地代理", close = "关闭兼容处理", off = " (disabled)";
  const no = reason => ({ allowed: false, reason, writes: [], kept: [] });
  const inUse = "还有地方指向这个本地代理，兼容处理不能关。", unclassified = "现在不能做（未分类）。";
  const cases = [
    ["proxied channel", {}, [restore], []],
    ["restored, compatibility still referenced", { data: [direct()] }, [reconnect, close + off], [inUse]],
    ["restored, nothing references the proxy", { data: [direct({ relay: closable })] }, [reconnect, close], []],
    ["references unverified", { data: [direct({ relay: { ...closable, compatibilityClose: { allowed: false, reason: "route_unverified" } } })] },
      [reconnect, close + off], [t("Cannot confirm whether anything still points to this local proxy, so compatibility processing stays on.")]],
    ["compatibility already off", { data: [direct({ relay: { ...closable, replayCompatibility: false }, reconnect: no("compatibility_off") })] },
      [reconnect + off, "开启兼容处理"], ["兼容处理是关的，不能重新接入。"]],
    ["old proxy port", { data: [channel({ routeDetail: "port_mismatch", reconnect: no("route_unknown") })] }, [restore, reconnect + off], ["先改回原地址，再重新接入。"]],
    ["diagnostic copy", { id: "cli-link-diagnostics-sample-a", data: [channel({ id: "cli-link-diagnostics-sample-a", kind: "diagnostic_copy", sourceId: "sample-a",
      routeDetail: "copy_relay", relay: null, restore: no("diagnostic_copy"), reconnect: no("diagnostic_copy") })] }, [], ["诊断副本不在这里改，在 CC Switch 里删掉即可。"]],
    ["no proxy settings", { data: [channel({ route: "none", relay: null, upstream: null, restore: no("relay_not_configured"), reconnect: no("relay_not_configured") })] }, [], []],
    ["orphan proxy address", { data: [channel({ route: "unknown", routeDetail: "orphan_relay", relay: null, restore: no("original_unknown"), reconnect: no("route_unknown") })] },
      [restore + off, reconnect + off], ["原地址不明，不凭空还原。", "有地址既不是原地址也不是当前本地代理，不覆盖。"]],
    ["address changed since setup", { data: [channel({ route: "unknown", routeDetail: "upstream_changed", restore: no("route_unknown"), reconnect: no("upstream_changed") })] },
      [restore + off, reconnect + off, close + off], ["有地址既不是原地址也不是当前本地代理，不覆盖。",
        t("The channel address changed after the proxy was set up; reconnecting would send requests to the old address."), inUse]],
    ["config written in an unsupported form", { data: [channel({ restore: no("config_unsupported"), reconnect: no("config_unsupported") })] },
      [restore + off, reconnect + off], ["这个渠道或 config.toml 的写法没法只改相关字段。"]],
    ["database unreadable", { data: [channel({ restore: no("catalog_unavailable"), reconnect: no("catalog_unavailable") })] }, [restore + off, reconnect + off], ["读不到 CC Switch 数据库。"]],
    ["no custom address", { data: [channel({ restore: no("channel_unsupported"), reconnect: no("channel_unsupported") })] }, [restore + off, reconnect + off], ["渠道没有可用的自定义地址。"]],
    // Anything not exactly allowed: true stays disabled; an unknown or missing reason is unclassified, not guessed.
    ["unclassified", { data: [channel({ restore: { allowed: "true", reason: null }, reconnect: no("mystery") })] }, [restore + off, reconnect + off], [unclassified]],
    ["missing plans", { data: [channel({ restore: null, reconnect: undefined })] }, [restore + off, reconnect + off], [unclassified]],
    ["read-only panel", { flags: { readOnly: true } }, [restore + off], []],
    ["read-only list", { data: { readOnly: true, catalog: "available", activeConfig: "available", channels: [channel()] } }, [restore + off], []],
    ["read-only reason", { data: [channel({ restore: no("read_only") })] }, [restore + off], []],
    ["another panel action running", { flags: { busy: true } }, [restore + off], []],
  ];
  for (const [name, options, actions, hints] of cases) {
    const { routes } = mount(options); await routes.refresh();
    assert.deepEqual({ actions: view(routes).actions, hints: view(routes).hints }, { actions, hints }, name);
  }
});

test("restoring asks first, shows progress, reports the outcome, then re-reads the routes", async () => {
  let finish;
  const { routes, calls } = mount({ loads: [{ readOnly: false, catalog: "available", activeConfig: "available", channels: [direct()] }],
    write: () => new Promise(resolve => { finish = resolve; }) });
  await routes.refresh();
  view(routes).button("改回原地址").onclick();
  assert.deepEqual(view(routes).confirm, [t(intentText.restore.impact), "会改 CC Switch 数据库和 config.toml，改前先备份。",
    t("supports_websockets has no recorded original value and stays as it is. Normal HTTP streaming still works."), "已打开的 Desktop 对话可能要新开对话才会用新地址。"]);
  assert.match(view(routes).confirm[0], /直连供应商原地址.*区域报错也会原样返回.*托管 CLI 仍通过窗口自己的本机代理/);
  assert.deepEqual(view(routes).actions, ["改回原地址 (disabled)"], "nothing else starts while a confirmation is open");
  assert.equal(calls.write.length, 0, "nothing is sent before confirming");
  view(routes).button("取消").onclick();
  assert.equal(view(routes).confirm, null); assert.deepEqual(view(routes).actions, ["改回原地址"]);

  view(routes).button("改回原地址").onclick(); view(routes).button("确认改回").onclick();
  assert.deepEqual(view(routes).status, ["正在改回原地址…"]); assert.equal(view(routes).confirm, null);
  assert.deepEqual(view(routes).actions, ["改回原地址 (disabled)"]); assert.deepEqual(calls.busy, [true]);
  routes.select("other"); routes.refresh();
  assert.equal(routes.busy(), true); assert.equal(calls.load, 1, "the list is not re-read while a write is running");
  const [input] = calls.write;
  assert.deepEqual({ ...input, requestId: undefined }, { channelId: "sample-a", intent: "restore", expectedRouteRevision: channel().routeRevision, requestId: undefined });
  assert.match(input.requestId, /^[a-z0-9][a-z0-9._-]{0,95}$/i);

  finish({ outcome: "completed", reason: null, duplicate: false, written: { catalog: "written", activeConfig: "written" } }); await settle();
  assert.deepEqual(view(routes).status, ["已改回原地址。"]);
  assert.deepEqual(calls.busy, [true, false]); assert.equal(calls.after, 1); assert.equal(calls.load, 2); assert.equal(routes.busy(), false);
  assert.equal(view(routes).pairs.路由, "直连原地址", "the refreshed route is shown and the selection did not move during the write");
  assert.deepEqual(view(routes).actions, ["重新接入本地代理", "关闭兼容处理 (disabled)"]);
});

test("conflict, rejection, failure and partial writes are never reported as done", async () => {
  const nothing = "什么都没写。";
  const cases = [
    [{ outcome: "conflict", reason: "revision_conflict" }, ["等待期间路由变了，什么都没写。请看刷新后的路由再确认。"], false],
    [{ outcome: "rejected", reason: "route_unknown" }, ["有地址既不是原地址也不是当前本地代理，不覆盖。", nothing], false],
    [{ outcome: "rejected", reason: "request_conflict" }, ["这个请求 ID 已用于不同内容。", nothing], false],
    [{ outcome: "rejected", reason: "read_only" }, ["面板是只读的。", nothing], false],
    [{ outcome: "rejected", reason: "hasOwnProperty" }, ["现在不能做（未分类）。", nothing], false],
    [{ outcome: "failed", reason: "lock_busy" }, ["这个渠道有别的操作在进行，稍后再试。", nothing], true],
    [{ outcome: "failed", reason: "backup_failed" }, ["写前备份失败。", nothing], false],
    [{ outcome: "failed", reason: "relay_start_failed" }, ["本地代理没能启动。", nothing], false],
    [{ outcome: "failed", reason: "relay_restart_required" }, ["本地代理版本旧，要先重启。", nothing], false],
    [{ outcome: "failed", reason: "catalog_busy" }, ["CC Switch 数据库被占用。", nothing], false],
    [{ outcome: "failed", reason: "catalog_write_failed" }, ["CC Switch 数据库写入失败，已回滚。", nothing], false],
    // Same reason name as the partial case below; here the database needed no change, so nothing was written.
    [{ outcome: "failed", reason: "active_config_write_failed" }, ["config.toml 没写成；CC Switch 数据库这次不用改。", nothing], false],
    [{ outcome: "failed", reason: "disk_on_fire" }, ["失败（未分类）。", nothing], false],
    [{ outcome: "partial", reason: "active_config_write_failed", written: { catalog: "written", activeConfig: "failed" }, backupId: "20261028T201500Z-1a2b3c" },
      ["只写了一部分：CC Switch 数据库已改，config.toml 没写成。", again,
        "CC Switch 数据库：已写入 · config.toml：没写成", "备份 20261028T201500Z-1a2b3c"], false],
    [{ outcome: "partial", reason: "active_config_changed", written: { catalog: "unchanged", activeConfig: "skipped" } },
      ["只写了一部分：CC Switch 数据库已改，config.toml 在这期间被别处改过，所以没动。", again,
        "CC Switch 数据库：本来就是目标值 · config.toml：不需要改"], false],
    [{ outcome: "partial", reason: "unconfirmed", written: { catalog: "unconfirmed", activeConfig: "not_attempted" }, backupId: "../../secret" },
      ["写入未确认：有一边写后读不回来。", again, "CC Switch 数据库：未确认 · config.toml：没走到这一步"], false],
    [{ outcome: "partial", reason: "eh", written: { catalog: "__proto__" } },
      ["写入未确认。", again, "CC Switch 数据库：未分类 · config.toml：未分类"], false],
    [{ outcome: "done" }, [unconfirmed], true],
    [null, [unconfirmed], true],
  ];
  for (const [response, status, retry] of cases) {
    const { routes } = mount({ write: async () => response }); await routes.refresh();
    await confirmAction(routes, "改回原地址", "确认改回");
    assert.deepEqual(view(routes).status, status, JSON.stringify(response));
    assert.doesNotMatch(view(routes).text, /已改回原地址。/);
    assert.equal(Boolean(view(routes).button("重试同一请求")), retry, JSON.stringify(response));
  }
});

const failure = (status, code, extra = {}) => Object.assign(new Error(`raw upstream detail ${TOKEN}`), { status, code, ...extra });

test("an unconfirmed write is retried with the same request ID; 400, 403, 413 and 415 say nothing was written", async () => {
  let attempt = 0;
  const { routes, calls } = mount({ write: async () => {
    if (++attempt === 1) throw failure(503, "channel_routes_unavailable");
    return { outcome: "completed", reason: null, duplicate: true };
  } });
  await routes.refresh();
  await confirmAction(routes, "改回原地址", "确认改回");
  assert.deepEqual(view(routes).status, [unconfirmed]);
  assert.equal(calls.load, 2, "the list is re-read so routeRevision can be checked");
  assert.doesNotMatch(view(routes).text, /raw upstream|[0-9a-f]{64}/);
  view(routes).button("重试同一请求").onclick(); await settle();
  assert.equal(calls.write.length, 2); assert.deepEqual(calls.write[1], calls.write[0], "the retry resends the same body and requestId");
  assert.deepEqual(view(routes).status, ["已改回原地址。"]); assert.equal(view(routes).button("重试同一请求"), undefined);
  await confirmAction(routes, "改回原地址", "确认改回");
  assert.notEqual(calls.write[2].requestId, calls.write[0].requestId, "a new confirmation is a new request");

  for (const [error, status, retry] of [
    [failure(400, "invalid_route_request"), "请求没被接受，什么都没写。请刷新后再试。", false],
    [failure(413), "请求没被接受，什么都没写。请刷新后再试。", false],
    [failure(415), "请求没被接受，什么都没写。请刷新后再试。", false],
    [failure(403), "面板只读或会话已过期，什么都没写。", false],
    [new Error("Dashboard is read only"), "面板只读或会话已过期，什么都没写。", false],
    [new TypeError("Failed to fetch"), unconfirmed, true],
    [Object.assign(new Error("incomplete"), { unconfirmed: true }), unconfirmed, true],
    [failure(500), unconfirmed, true],
  ]) {
    const { routes } = mount({ write: async () => { throw error; } }); await routes.refresh();
    await confirmAction(routes, "改回原地址", "确认改回");
    assert.deepEqual(view(routes).status, [status], error.message);
    assert.equal(Boolean(view(routes).button("重试同一请求")), retry, error.message);
  }
});

test("turning compatibility off explains the impact and sends the existing diagnostics request", async () => {
  const { routes, calls } = mount({ data: [direct({ relay: { ...closable, revision: 7 } })] }); await routes.refresh();
  view(routes).button("关闭兼容处理").onclick();
  assert.deepEqual(view(routes).confirm, [t(intentText.close.impact)]);
  assert.match(view(routes).confirm[0], /停用区域报错清理.*不再自动启动渠道代理.*仍经各自的本机代理.*所有引用此渠道代理的客户端切回原地址/);
  view(routes).button("确认关闭").onclick();
  assert.deepEqual(view(routes).status, ["正在关闭兼容处理…"]);
  await settle();
  assert.equal(calls.write.length, 0);
  assert.deepEqual({ ...calls.close[0], requestId: undefined },
    { channelId: "sample-a", threadIds: [], enabled: false, replayCompatibility: false, expectedRevision: 7, requestId: undefined });
  assert.match(calls.close[0].requestId, /^[a-z0-9][a-z0-9._-]{0,95}$/i);
  assert.deepEqual(view(routes).status, ["兼容处理已关闭。"]); assert.equal(calls.after, 1);

  for (const [error, status, retry] of [[{ status: 409, code: "diagnostics_route_in_use" }, "还有地方指向这个本地代理，兼容处理不能关。", false],
    [{ status: 409, code: "diagnostics_route_unverified" }, t("Cannot confirm whether anything still points to this local proxy, so compatibility processing stays on."), false],
    [{ status: 409, code: "revision_conflict" }, "诊断设置已变化，请刷新后重试。", false],
    [{ status: 409, code: "request_conflict" }, "请求没被接受，什么都没写。请刷新后再试。", false], [{ status: 503 }, unconfirmed, true]]) {
    const { routes, calls } = mount({ data: [direct({ relay: closable })], close: async () => { throw failure(error.status, error.code); } });
    await routes.refresh(); await confirmAction(routes, "关闭兼容处理", "确认关闭");
    assert.deepEqual(view(routes).status, [status], error.code ?? String(error.status));
    const again = view(routes).button("重试同一请求");
    assert.equal(Boolean(again), retry);
    if (again) { again.onclick(); await settle(); assert.deepEqual(calls.close[1], calls.close[0], "the retry reuses the same requestId"); }
  }
});

test("compatibility can be enabled again without implicitly rewriting a channel route", async () => {
  const off = direct({ relay: { ...closable, revision: 8, replayCompatibility: false }, reconnect: { allowed: false, reason: "compatibility_off", writes: [], kept: [] } });
  const { routes, calls } = mount({ data: [off], loads: [{ channels: [direct()] }] });
  await routes.refresh();
  view(routes).button("开启兼容处理").onclick();
  assert.deepEqual(view(routes).confirm, [t(intentText.enable.impact)]);
  assert.equal(calls.close.length, 0, "opening the confirmation does not write");
  view(routes).button("取消").onclick();
  assert.equal(calls.close.length, 0, "cancelling does not write");
  await confirmAction(routes, "开启兼容处理", "确认开启");
  assert.deepEqual({ ...calls.close[0], requestId: undefined },
    { channelId: "sample-a", threadIds: [], enabled: false, replayCompatibility: true, expectedRevision: 8, requestId: undefined });
  assert.equal(calls.write.length, 0, "enabling compatibility does not restore or reconnect the route");
  assert.deepEqual(view(routes).status, [t(intentText.enable.done)]);
  assert.equal(view(routes).button("重新接入本地代理").disabled, false);
  assert.equal(view(routes).button("开启兼容处理"), undefined);

  const readOnly = mount({ data: [off], flags: { readOnly: true } });
  await readOnly.routes.refresh();
  assert.equal(view(readOnly.routes).button("开启兼容处理").disabled, true);
});

test("compatibility enable reports an unavailable service and reuses uncertain requests", async () => {
  const off = direct({ relay: { ...closable, replayCompatibility: false }, reconnect: { allowed: false, reason: "compatibility_off" } });
  const unavailable = mount({ data: [off], close: async () => ({ serviceError: "diagnostics_restart_required" }) });
  await unavailable.routes.refresh();
  await confirmAction(unavailable.routes, "开启兼容处理", "确认开启");
  assert.deepEqual(view(unavailable.routes).status, ["兼容设置已保存，但服务尚未就绪。重新接入前请先检查渠道诊断。"]);
  assert.equal(unavailable.calls.write.length, 0);

  const uncertain = mount({ data: [off], close: async () => { throw failure(503); } });
  await uncertain.routes.refresh();
  await confirmAction(uncertain.routes, "开启兼容处理", "确认开启");
  assert.deepEqual(view(uncertain.routes).status, [unconfirmed]);
  view(uncertain.routes).button("重试同一请求").onclick(); await settle();
  assert.deepEqual(uncertain.calls.close[1], uncertain.calls.close[0]);
  assert.equal(uncertain.calls.write.length, 0);
});

test("the confirmation lists exactly what will be written and what stays as it is", async () => {
  const impact = t(intentText.restore.impact), websocket = t("supports_websockets has no recorded original value and stays as it is. Normal HTTP streaming still works.");
  const desktop = "已打开的 Desktop 对话可能要新开对话才会用新地址。";
  for (const [writes, kept, lines] of [
    [["catalog"], [], [impact, "会改 CC Switch 数据库，改前先备份。"]],
    [["activeConfig"], ["supports_websockets"], [impact, "会改 config.toml，改前先备份。", websocket, desktop]],
    [["catalog", "catalog", "elsewhere"], ["other_field"], [impact, "会改 CC Switch 数据库，改前先备份。"]],
    ["catalog", "supports_websockets", [impact]],
  ]) {
    const { routes } = mount({ data: [channel({ restore: { allowed: true, reason: null, writes, kept } })] }); await routes.refresh();
    view(routes).button("改回原地址").onclick();
    assert.deepEqual(view(routes).confirm, lines, JSON.stringify({ writes, kept }));
  }
  const { routes } = mount({ data: [direct()], loads: [{ readOnly: false, catalog: "available", activeConfig: "available", channels: [channel()] }] });
  await routes.refresh(); view(routes).button("重新接入本地代理").onclick();
  assert.deepEqual(view(routes).confirm, [t(intentText.reconnect.impact), "会改 CC Switch 数据库和 config.toml，改前先备份。", desktop]);
  assert.match(view(routes).confirm[0], /Desktop、手动 CLI 和 CLI Link 窗口都会经过本地代理.*记下原值/);
  await routes.refresh();
  assert.equal(view(routes).button("确认接入").disabled, true, "a confirmation left open is not sent once the refreshed route no longer allows it");
});

test("remote strings render as text and no proxy token or raw error reaches the page", async () => {
  const evil = `<img src=x onerror="alert(1)"> ${TOKEN}`;
  const row = channel({ id: evil, name: evil, route: evil, routeDetail: evil, upstream: `https://evil.example/${TOKEN}?<script>`,
    clients: { desktop: evil, manualCli: evil, bridgeCli: evil }, restore: { allowed: true, reason: evil, writes: [evil], kept: [evil] }, reconnect: { allowed: false, reason: evil } });
  const { routes, calls } = mount({ id: evil, data: [row], write: async () => ({ outcome: "partial", reason: evil, written: { catalog: evil, activeConfig: evil }, backupId: `<b>${TOKEN}` }) });
  await routes.refresh();
  view(routes).button("改回原地址").onclick();
  assert.deepEqual(view(routes).confirm, [t(intentText.restore.impact)]);
  view(routes).button("确认改回").onclick(); await settle();
  assert.equal(calls.write[0].channelId, evil, "the id is only sent back, never shown");
  assert.equal(view(routes).pairs.原地址, "https://evil.example");
  for (const item of walk(routes.element)) {
    assert.doesNotMatch(item.textContent, /<img|<script|<b>|onerror|[0-9a-f]{64}/);
    for (const key of ["innerHTML", "outerHTML"]) assert.equal(Object.hasOwn(item, key), false);
  }
  assert.deepEqual(view(routes).status, ["写入未确认。", again, "CC Switch 数据库：未分类 · config.toml：未分类"]);
  // An unclassified route is not "relay", so closing compatibility shows, held by the backend's own reason.
  assert.deepEqual(view(routes).hints, ["现在不能做（未分类）。", "还有地方指向这个本地代理，兼容处理不能关。"]);
});

test("an older backend without the route endpoint hides the block; other read failures say so plainly", async () => {
  const missing = mount({ data: failure(404) }); await missing.routes.refresh();
  assert.equal(view(missing.routes).hidden, true);
  const broken = mount({ data: failure(503, "channel_routes_unavailable"), loads: [{ readOnly: false, catalog: "available", activeConfig: "available", channels: [channel()] }] });
  await broken.routes.refresh();
  assert.deepEqual(view(broken.routes).status, ["渠道路由读不了，可刷新重试。"]); assert.deepEqual(view(broken.routes).pairs, {});
  assert.doesNotMatch(view(broken.routes).text, /raw upstream|[0-9a-f]{64}/);
  await broken.routes.refresh();
  assert.deepEqual(view(broken.routes).status, []); assert.deepEqual(view(broken.routes).actions, ["改回原地址"]);
  const absent = mount({ id: "not-listed" }); await absent.routes.refresh();
  assert.equal(view(absent.routes).hidden, true);
});

test("every route string has Chinese text", () => {
  const block = source.slice(source.indexOf("// Closed enums from docs/relay-routing-contract.zh-CN.md §2."), source.indexOf("export function createDesktopDiagnosticsPanel"));
  // Literals with a space or a capital are shown to people; bare identifiers are keys and classes.
  const shownAsIs = new Set(["Dashboard is read only"]);
  const literals = [...block.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(match => match[1]).filter(text => /\s|^[A-Z]/.test(text) && !shownAsIs.has(text));
  assert.ok(literals.length > 60, `found ${literals.length}`);
  for (const text of [...literals, ...Object.values(writtenStates)]) assert.ok(text === "Cancel" || zh[text], `missing zh: ${text}`);
  assert.match(appSource, /^\s*"Cancel": "取消",$/m);
  assert.match(appSource, /\.\.\.diagnosticTranslations,/);
});

// The manual connection entry is covered in manual-connection-ui.test.mjs.
test("the diagnostics panel puts the route block under the channel picker and never reads the token-bearing config text", () => {
  const panel = source.slice(source.indexOf("export function createDesktopDiagnosticsPanel"));
  assert.match(panel, /dialog\.append\(search, routes\.element, actions, list, more, records\.element\)/);
  assert.match(panel, /channel\.onchange = \(\) => \{[^}]*selectChannel\(\)/);
  assert.match(panel, /routes\.select\(codex \? channel\.value : ""\)/);
  assert.match(panel, /configureCompatibility: input => setDesktopDiagnostics\(input, scope\)/);
  assert.match(panel, /load: readChannelRoutes, write: setChannelRoute/);
  assert.match(panel, /dialog\.addEventListener\("cancel", event => \{ if \(busy\) event\.preventDefault\(\); \}\)/);
  assert.doesNotMatch(source, /\.config\b|console\.|innerHTML|insertAdjacentHTML|outerHTML/);
});
