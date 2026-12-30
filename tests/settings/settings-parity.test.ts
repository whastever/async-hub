import assert from "node:assert/strict";
import { test } from "node:test";
import {
  chatAppearance,
  defaultChatAppearance,
  prefs,
  request,
  type ChatThread,
  type LocalFont,
} from "../../packages/protocol/src";
import {
  readTheme,
  parseTheme,
  storeTheme,
  availableStyles,
  supportedStyle,
  contrastRatio,
  palettes,
  paletteProblem,
  paletteVariables,
} from "../../apps/desktop/src/renderer/settings/appearance/interface-theme";
import { punctuationEdit } from "../../apps/desktop/src/renderer/shared/smart-punctuation";
import { archiveGroups } from "../../apps/desktop/src/renderer/settings/data/archive-order";
import { inspectHooks, localHandlers } from "../../apps/desktop/src/renderer/settings/host/hook-report";
import { isTestFile } from "../../apps/desktop/src/renderer/development/development-lines";
import { macVoices, voiceCatalog } from "../../apps/desktop/src/main/voice/local-voices";
import { normalizeFonts } from "../../apps/desktop/src/main/system/local-fonts";
import { thirdPartyNotices } from "../../scripts/third-party";

test("TASK_0022 · 本机音色按语言去重，试听只接受编号，不接收正文和路径", () => {
  const rows = macVoices(
    [
      "Tingting (中文)  zh_CN   # 你好",
      "James  en_GB    # Hello",
      "Tingting (中文)  zh_CN   # Hi",
      "? en_US # ignore",
    ].join("\n"),
  );
  assert.deepEqual(
    rows.map((row) => row.id),
    ["zh-CN:Tingting (中文)", "en-GB:James"],
  );
  assert.deepEqual(
    voiceCatalog([
      { name: "", lang: "en_US" },
      { name: "--help", lang: "fr-FR" },
      { name: "x", lang: "../" },
    ]),
    [],
  );
  const cmd = { op: "voiceExample", id: rows[0].id };
  assert(request.safeParse(cmd).success);
  assert(!request.safeParse({ ...cmd, text: "其他正文" }).success);
  assert(!request.safeParse({ ...cmd, path: "/tmp/other.wav" }).success);
});

/** 经过主进程使用的严格偏好入口，不绕过运行时校验。 */
function valid(data: unknown) {
  return request.safeParse({ op: "pref", data }).success;
}

test("TASK_0022 · 旧偏好和新增控件分开写入，越界输入与脚本不能进入偏好", () => {
  assert(valid(prefs));
  for (const chatWidth of ["standard", "wide", "full"]) assert(valid({ chatWidth }));
  assert(
    valid({
      notificationSound: "ping",
      petSize: 32,
      miniPet: "sprout",
      snapshotSound: true,
      voiceName: "测试",
      plainText: true,
    }),
  );
  assert(
    valid({
      environmentDetails: {
        name: "示例",
        description: "本机",
        actions: [{ icon: "test", name: "验证" }],
      },
    }),
  );
  for (const data of [
    { motion: "unknown" },
    { chatWidth: "100%" },
    { contrastMode: "true" },
    { pageSize: 11 },
    { pageSize: 25 },
    { petSize: 500 },
    { miniPet: "../file" },
    { notificationSound: "file://test" },
    { snapshotSound: 1 },
    { environmentDetails: { name: " ", description: "", actions: [] } },
    {
      environmentDetails: {
        name: "默认",
        description: "",
        actions: [{ icon: "test", name: "  " }],
      },
    },
    {
      environmentDetails: {
        name: "默认",
        description: "",
        actions: [{ icon: "run", name: "运行", command: "untrusted" }],
      },
    },
    { uiFont: "foo; color: red" },
    { uiStyle: "unsupported" },
    { codeStyle: "other" },
  ])
    assert(!valid(data));
});

test("TASK_0022 · 第三方声明来自安装树和 Chromium，许可正文完整且无打包路径", () => {
  const rows = thirdPartyNotices();
  for (const name of [
    "croner",
    "react",
    "electron",
    "drizzle-orm",
    "shiki",
    "js-tiktoken",
    "saxes",
  ])
    assert(
      rows.some((r) => r.name === name && r.version && r.text.trim().length > 100),
      name,
    );
  assert(rows.some((r) => r.version === "Chromium"));
  assert(rows.every((row) => !!row.text.trim() && !row.text.includes(process.cwd())));
  assert(!rows.some((r) => r.name === "electron-builder"));
});

test("TASK_0022 · 两套主题的颜色和字体独立，导出后在新配置中回读，关闭独立模式保留方案", () => {
  const light = readTheme(prefs, "light"),
    dark = readTheme(prefs, "dark");
  light.palette = palettes.light["薄荷"];
  light.uiFont = "Test Family";
  light.uiStyle = "bold";
  light.chatAppearance = { ...defaultChatAppearance, size: 19 };
  dark.palette = palettes.dark["深海"];
  const both = { ...prefs, ...storeTheme(light), ...storeTheme(dark) };
  assert(valid(both));
  assert.deepEqual(readTheme(both, "light"), light);
  assert.deepEqual(readTheme(both, "dark"), dark);
  assert.equal(readTheme({ ...both, separateThemes: false }, "light").uiFont, "");
  assert.equal(readTheme({ ...both, separateThemes: false }, "light", true).uiFont, "Test Family");
  const files: LocalFont[] = [
    { family: "Test Family", label: "样例", styles: ["regular", "bold"] },
  ];
  const imported = parseTheme(JSON.stringify(light), files);
  assert.deepEqual(readTheme({ ...prefs, ...storeTheme(imported) }, "light"), light);
  assert.equal(chatAppearance.parse(imported.chatAppearance).size, 19);
  assert.equal(valid({ darkTheme: light }), false);
  for (const mode of [palettes.light, palettes.dark])
    for (const p of Object.values(mode)) assert.equal(paletteProblem(p), "");
  assert.equal(contrastRatio("#000000", "#ffffff"), 21);
  assert.notEqual(
    paletteVariables(light.palette)["--line"],
    paletteVariables(light.palette, true)["--line"],
  );
});

test("TASK_0022 · 主题拒绝无效色值、低对比、恶意字段、未知版本及缺失字体", () => {
  const v = readTheme(prefs, "light");
  assert.throws(() => parseTheme("no", []), /格式/);
  for (const patch of [{ format: "other" }, { alerts: false }, { codeFont: "x; color:red" }])
    assert.throws(() => parseTheme(JSON.stringify({ ...v, ...patch }), []), /格式|版本/);
  assert.throws(() => parseTheme(JSON.stringify({ ...v, uiFont: "Missing" }), []), /未安装/);
  for (const surface of ["#ccc", "url(x)", v.palette.ink]) {
    const palette = { ...v.palette, surface };
    assert.throws(() => parseTheme(JSON.stringify({ ...v, palette }), []), /色值|对比度/);
  }
  assert(!valid({ lightTheme: { ...v, palette: { ...v.palette, contrast: 101 } } }));
  const families = normalizeFonts([
    { family: "Alpha", styles: ["regular", "regular", "invalid", "bold"] },
  ]);
  assert.deepEqual(availableStyles("Alpha", families), ["regular", "bold"]);
  const boldOnly = normalizeFonts([{ family: "Strong", styles: ["bold"] }]);
  const strong = { ...v, uiFont: "Strong", uiStyle: supportedStyle("Strong", boldOnly) };
  assert.equal(strong.uiStyle, "bold");
  assert.deepEqual(parseTheme(JSON.stringify(strong), boldOnly), strong);
  assert.equal(supportedStyle("Alpha", families, "italic"), "regular");
  assert.throws(
    () => parseTheme(JSON.stringify({ ...v, codeFont: "Alpha", codeStyle: "italic" }), families),
    /样式/,
  );
});

test("TASK_0022 · 智能标点只影响文稿内的连续键入，保留代码、命令及链接", () => {
  for (const [text, expected] of [
    ["请看...", "…"],
    ["提醒--", "—"],
    ["范围->", "→"],
    ["大小>=", "≥"],
    ['你好"', "“"],
    ['“内容"', "”"],
  ])
    assert.equal(punctuationEdit(text, text.length)?.value, expected);
  for (const text of [
    "git status --",
    "pnpm run --",
    "https://example.test/--",
    "\u0060foo--",
    "~~~ts\nx--",
    "\u0060\u0060\u0060\nx--",
  ])
    assert.equal(punctuationEdit(text, text.length), undefined, text);
  assert.deepEqual(punctuationEdit("开始...后文", 5), { start: 2, value: "…" });
});

test("TASK_0022 · 归档排序保留旧数据缺失语义及同名稳定性，分组后分页数量不漂移", () => {
  const rows = [
    { id: "b", title: "Z", createdAt: 5, archivedAt: 10, projectId: "p" },
    { id: "c", title: "A", createdAt: 4, archivedAt: 15, projectId: "p" },
    { id: "a", title: "A", updated: 60, archivedAt: 90 },
  ] as ChatThread[];
  const projects = [{ id: "p", name: "示例", pinned: false }];
  const view = archiveGroups(rows, projects, "created", true, 1);
  assert.equal(view[0].count, 2);
  assert.equal(view[0].name, "示例");
  assert.equal(view[0].items[0].id, "b");
  assert.deepEqual(
    archiveGroups(rows, projects, "created", false, 4)[0].items.map((t) => t.id),
    ["b", "c", "a"],
  );
  assert.deepEqual(
    archiveGroups(rows, projects, "title", false, 4, "zh-CN")[0].items.map((t) => t.id),
    ["a", "c", "b"],
  );
  assert.equal(archiveGroups(rows, projects, "archived", true, 4)[0].name, "独立对话");
});

test("TASK_0022 · 钩子按来源分组，多处理器、重复声明和加载失败互不掩盖", () => {
  const command = { type: "command", command: "secret-sample", timeout: 12 };
  const text = JSON.stringify({
    hooks: {
      PreToolUse: [{ matcher: "Edit|Write", hooks: [command, { ...command, command: "second" }] }],
      SessionEnd: [{ hooks: [{ ...command, timeout: 4 }] }],
      Stop: [{ hooks: [{ ...command, timeout: undefined }] }],
    },
  });
  const reports = inspectHooks([
    { name: "one", text },
    { name: "bad", text: "{" },
    { name: "two", text },
  ]);
  assert.equal(reports[0].handlers.length, 3);
  assert.equal(reports[0].handlers[0].matcher, "Edit|Write");
  assert.equal(reports[0].handlers[0].timeout, "12 秒");
  assert.match(reports[0].handlers[2].timeout, /600/);
  assert.match(reports[0].issues[0], /3 秒/);
  assert.match(reports[1].issues[0], /解析/);
  assert.match(reports[2].issues.join(""), /重复触发/);
  assert(!JSON.stringify(reports).includes("secret-sample"));
  assert.equal(
    localHandlers({ ...prefs, hooks: { build: "banner", failure: "off" } }).handlers.length,
    2,
  );
});

test("TASK_0022 · 折叠只匹配测试目录与常见测试命名，不匹配业务文件名子串", () => {
  for (const path of [
    "src/test/index.ts",
    "src/__tests__/a.ts",
    "src/a.test.tsx",
    "lib/a.spec.js",
    "foo_test.go",
    "TestSuiteTests.java",
    "win\\tests\\x.vue",
    "test_foo.py",
  ])
    assert(isTestFile(path), path);
  for (const path of [
    "latest.ts",
    "src/contest.ts",
    "specification/app.tsx",
    "foo/testing.ts",
    "src/file.ts",
  ])
    assert(!isTestFile(path), path);
});
