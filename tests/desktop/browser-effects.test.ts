import { test } from "node:test";
import assert from "node:assert/strict";
import {
  request,
  localBrowsing,
  agentActions,
  siteCategories,
  type LocalBrowsing,
} from "../../packages/protocol/src";
import {
  routeWeb,
  canSynchronize,
  administratorBlock,
  agentSummaries,
  agentPolicy,
  resourcePolicy,
  stripThirdParty,
  stripHeaders,
  sitePolicy,
  mediaPolicies,
  mergeBrowserRecords,
  pageExtension,
  type BrowserPrefs,
} from "../../apps/desktop/src/main/browser/browser-policy";
import { parseBrowseList } from "../../apps/desktop/src/renderer/settings/browser/browser-preview";

import { appendBrowserNote } from "../../apps/desktop/src/renderer/settings/browser/browser-draft";
import type { ChatSession } from "../../apps/desktop/src/renderer/chat/chat";
const origin = "https://site.test",
  other = "https://assets.test";
const prefs: BrowserPrefs = {
  appliedPreferences: {
    embedded: true,
    browserPlugin: true,
    allowHistory: true,
  },
};
/** 每条断言独立创建资料，避免上一条测试批准过的例外泄露。 */
function fresh(): LocalBrowsing {
  return localBrowsing.parse({
    records: { 书签: [], 历史记录: [], 下载记录: [], 扩展程序: [] },
    agents: {},
    locations: {},
    extensions: {},
  });
}

test("18.01.01、18.02.02–04 · 启用与授权并行，原可信域限制和只复制仍优先", () => {
  assert.equal(routeWeb(origin, prefs, false).embedded, false);
  assert.equal(routeWeb(origin, {}, true).embedded, false);
  assert.throws(
    () =>
      routeWeb(
        origin + "/pull/1",
        { appliedPreferences: { embedded: true, reviewLink: "内置浏览器" } },
        false,
      ),
    /连接/,
  );
  assert.equal(routeWeb(origin, prefs, true).embedded, true);
  assert.equal(routeWeb(origin, prefs, true, true).embedded, false);
  assert.equal(
    routeWeb(origin, { ...prefs, browserMode: "copy" }, true).embedded,
    false,
  );
  assert.throws(() =>
    routeWeb(origin, { ...prefs, browserMode: "trusted" }, true),
  );
  const overrides = {
    ...prefs,
    appliedPreferences: {
      ...prefs.appliedPreferences,
      localLink: "系统默认浏览器",
      reviewLink: "系统默认浏览器",
      pluginLink: "系统默认浏览器",
    },
  };
  for (const raw of [
    "http://localhost:8000/",
    "http://127.0.0.1:8080",
    "http://[::1]/",
    origin + "/pull/9",
    origin + "/-/merge_requests/33?x",
    origin + "/link.png",
  ])
    assert.equal(routeWeb(raw, overrides, true).embedded, false, raw);
  assert.equal(
    routeWeb(
      origin + "/link.png",
      {
        appliedPreferences: {
          ...overrides.appliedPreferences,
          browserPlugin: false,
        },
      },
      true,
    ).embedded,
    true,
  );
  assert.equal(
    routeWeb("https://localhost.example.org/", overrides, true).embedded,
    true,
  );
});
test("18.03.01–08 · 五项授权独立，逐站覆盖、撤销、禁用工具和关闭历史不互相代替", () => {
  const d = fresh();
  for (const action of agentActions) {
    d.agents[origin] = { [action]: "阻止" };
    assert.equal(agentPolicy(d, prefs, origin, action), "阻止");
    assert.equal(agentPolicy(d, prefs, other, action), "询问");
    for (const otherAction of agentActions.filter((a) => a !== action))
      assert.equal(agentPolicy(d, prefs, origin, otherAction), "询问");
    d.agents[origin] = { [action]: "允许" };
    assert.equal(agentPolicy(d, prefs, origin, action), "允许");
    assert.equal(
      agentPolicy(d, { ...prefs, browserMode: "trusted" }, origin, action),
      "阻止",
    );
    assert.equal(
      agentPolicy(
        d,
        { appliedPreferences: { embedded: true } },
        origin,
        action,
      ),
      "阻止",
    );
    delete d.agents[origin];
    assert.equal(agentPolicy(d, prefs, origin, action), "询问");
  }
  d.agents[origin] = { historyAccess: "允许" };
  assert.equal(
    agentPolicy(
      d,
      {
        appliedPreferences: {
          ...prefs.appliedPreferences,
          allowHistory: false,
        },
      },
      origin,
      "historyAccess",
    ),
    "阻止",
  );
});
test("18.10.01–17 · 逐站精确匹配、跨源隔离、媒体和设备不默认授权", () => {
  const d = fresh();
  for (const category of siteCategories) {
    d.locations[category] = {
      base: "阻止",
      rules: { [origin]: "允许" },
      labels: {},
    };
    assert.equal(
      sitePolicy(d, origin + "/article", category),
      "允许",
      category,
    );
    assert.equal(sitePolicy(d, origin + ":444", category), "阻止", category);
    assert.equal(sitePolicy(d, other, category), "阻止", category);
    delete d.locations[category].rules[origin];
    assert.equal(sitePolicy(d, origin, category), "阻止");
  }
  const checks = {
    geolocation: "位置",
    "clipboard-read": "剪贴板",
    notifications: "通知",
    "background-sync": "后台同步",
    mediaKeySystem: "受保护内容 ID",
    usb: "USB 设备",
  };
  for (const [k, v] of Object.entries(checks))
    assert.deepEqual(mediaPolicies(k), [v]);
  assert.deepEqual(mediaPolicies("media", ["audio", "video"]), [
    "麦克风",
    "摄像头",
  ]);
  assert.deepEqual(mediaPolicies("media", ["unknown"]), []);
  assert.deepEqual(mediaPolicies("display-capture"), []);
  assert.deepEqual(mediaPolicies("openExternal"), []);
});
test("18.01.04、18.10.07–09、12、14 · 脚本、图片、第三方请求、嵌入与广告按站点策略过滤", () => {
  const d = fresh();
  for (const [kind, name] of [
    ["image", "图像"],
    ["script", "JavaScript"],
    ["subFrame", "嵌入内容"],
  ] as const) {
    d.locations[name] = {
      base: "允许",
      rules: { [name === "嵌入内容" ? other : origin]: "阻止" },
      labels: {},
    };
    assert.equal(resourcePolicy(d, origin, other, kind), "阻止");
    assert.equal(resourcePolicy(d, other, origin, kind), "允许");
  }
  assert.equal(
    resourcePolicy(d, origin, "https://a.doubleclick.net/embed", "subFrame"),
    "阻止",
  );
  assert.equal(
    resourcePolicy(d, origin, "https://a.doubleclick.net/banner", "image"),
    "阻止",
  );
  assert.equal(
    resourcePolicy(d, other, "https://a.doubleclick.net/banner", "script"),
    "阻止",
  );
  assert.equal(
    resourcePolicy(d, other, "https://nodoubleclick.net/banner", "script"),
    "允许",
  );
  assert(stripThirdParty(d, origin, other, "image"));
  assert(!stripThirdParty(d, origin, origin, "image"));
  d.locations["第三方 Cookie"] = {
    base: "阻止",
    rules: { [origin]: "允许" },
    labels: {},
  };
  assert(!stripThirdParty(d, origin, other, "image"));
  assert.deepEqual(
    stripHeaders({ "sEc-GpC": "0", cookie: "sample", Accept: "image/png" }, [
      "cookie",
      "sec-gpc",
    ]),
    { Accept: "image/png" },
  );
  assert.deepEqual(
    stripHeaders({ "Set-Cookie": ["sample"] }, ["set-cookie"]),
    {},
  );
});
test("18.04、18.07、18.09、18.11 · 显式路径导入、重复与失败、时间和代理标识、禁用扩展及按站点注入", () => {
  const data = fresh();
  const sample = {
    title: "本地",
    url: origin + "/article",
    agent: true,
    permissions: ["color"],
  };
  const input = {
    bookmarks: [sample, sample, { ...sample, url: origin + "?a=1" }],
    history: [sample],
    extensions: [sample],
    downloads: [sample],
    passwords: [{ title: "never" }],
  };
  const preview = parseBrowseList(input);
  assert.equal(preview.result.书签[0].url, undefined);
  const parsed = parseBrowseList(input, true);
  assert.equal(parsed.duplicate, 1);
  assert.equal(parsed.skipped, 1);
  assert.equal(parsed.result.历史记录[0].agent, true);
  assert.equal(parsed.result.书签[0].url, origin + "/article");
  assert.doesNotMatch(JSON.stringify(parsed), /never/);
  const result = mergeBrowserRecords(data.records, parsed.result);
  assert.equal(result.added, 4);
  assert.equal(mergeBrowserRecords(result.next, parsed.result).duplicates, 4);
  assert.equal(pageExtension(data, origin), "");
  data.extensions[origin] = { enabled: true, mode: "阅读配色" };
  assert.match(pageExtension(data, origin), /background/);
  assert.equal(pageExtension(data, other), "");
  data.extensions[origin].enabled = false;
  assert.equal(pageExtension(data, origin), "");
});
test("18 · 宿主命令白名单不接受任意脚本、路径、凭据和原始 Cookie", () => {
  const allowed = (data: unknown) =>
    request.safeParse({ op: "browserControl", data }).success;
  for (const action of [
    "state",
    "connect",
    "disconnect",
    "pickFolder",
    "clearDownloads",
    "clearCookies",
  ])
    assert(allowed({ action }));
  for (const cmd of [
    { action: "importCookies" },
    { action: "pickFolder", path: "/tmp" },
    { action: "importCookies", value: "raw" },
    { action: "open", url: "file:///tmp", agent: false },
    { action: "open", url: "https://u@x.test", agent: false },
    { action: "agents", value: { [origin + "/"]: { upload: "允许" } } },
    { action: "extension", origin, value: { enabled: true, mode: "script" } },
  ])
    assert(!allowed(cmd));
  assert(
    !request.safeParse({
      op: "browserToolbar",
      data: { action: "read", script: "custom" },
    }).success,
  );
});

test("18.10.11 · 只有明确受信的 HTTPS 主页面可以获得同步权限，禁用脚本、降级或工具模式拒绝", () => {
  const data = fresh();
  const trusted = { ...prefs, trustedSites: [origin] };
  assert(!canSynchronize(data, trusted, origin, false));
  data.locations["后台同步"] = {
    base: "阻止",
    rules: { [origin]: "允许" },
    labels: {},
  };
  assert(canSynchronize(data, trusted, origin, false));
  assert(!canSynchronize(data, prefs, origin, false));
  assert(!canSynchronize(data, trusted, origin, true));
  assert(
    !canSynchronize(data, { ...trusted, browserMode: "copy" }, origin, false),
  );
  assert(!canSynchronize(data, trusted, other, false));
  data.locations["JavaScript"] = { base: "阻止", rules: {}, labels: {} };
  assert(!canSynchronize(data, trusted, origin, false));
});
test("18.01.03 · 草稿正在提交或达到容量时不覆盖文字、附件及其他对话", () => {
  const session: ChatSession = { drafts: new Map() };
  const current = { text: "未发送", files: [] };
  session.drafts.set("new:", current);
  session.drafts.set("new:project", current);
  const note = { note: "来自网页", png: "AQID" };
  session.revealDraft = () => false;
  assert.equal(appendBrowserNote(session, note, assert.fail), "busy");
  assert.equal(session.drafts.get("new:"), current);
  delete session.revealDraft;
  assert.equal(
    appendBrowserNote(
      session,
      { ...note, png: "A".repeat(5 * 1024 * 1024 + 4) },
      assert.fail,
    ),
    "capacity",
  );
  assert.equal(session.drafts.get("new:"), current);
  let open = false;
  assert.equal(
    appendBrowserNote(session, note, () => {
      open = true;
    }),
    "added",
  );
  assert(open);
  assert.equal(session.drafts.get("new:")?.text, "未发送\n\n来自网页");
  assert.equal(session.drafts.get("new:")?.files[0]?.data, "AQID");
  assert.equal(session.drafts.get("new:project"), current);
  const full = { text: "A".repeat(100000), files: [] };
  session.drafts.set("new:", full);
  assert.equal(appendBrowserNote(session, note, assert.fail), "capacity");
  assert.equal(session.drafts.get("new:"), full);
});

test("18.03.03、07 · 继承和站点覆盖原因区分工具开关、可信来源和本次页面受管限制", () => {
  const data = fresh();
  data.agents[origin] = { webTools: "允许" };
  const global = {
    ...prefs,
    appliedPreferences: { ...prefs.appliedPreferences, webTools: "阻止" },
  };
  assert.match(
    agentSummaries(data, global, origin).webTools,
    /允许 · 站点例外/,
  );
  assert.match(
    agentSummaries(data, { ...global, browserMode: "copy" }, origin).webTools,
    /阻止 · 外链只允许复制/,
  );
  assert.match(
    agentSummaries(data, { ...global, browserMode: "trusted" }, origin)
      .webTools,
    /阻止 · 不在可信来源/,
  );
  assert.match(
    agentSummaries(data, { appliedPreferences: { embedded: true } }, origin)
      .webTools,
    /阻止 · 未启用浏览插件/,
  );
  delete data.agents[origin];
  assert.match(
    agentSummaries(data, global, origin).webTools,
    /阻止 · 继承全局默认/,
  );
  const denied = "ERR_BLOCKED_BY_ADMINISTRATOR";
  assert(administratorBlock(origin, origin + "/page", denied, true));
  assert(!administratorBlock(origin, origin, denied, false));
  assert(!administratorBlock(origin, origin, "ERR_BLOCKED_BY_CLIENT", true));
  assert(!administratorBlock(origin, other, denied, true));
});
