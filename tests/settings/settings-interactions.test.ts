import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../../apps/engine/src/engine";
import { Store } from "../../apps/engine/src/store";
import {
  request,
  shortcutDefaults,
  draftFlags,
  draftChoices,
  type ChatThread,
  type DiskReport,
} from "../../packages/protocol/src";
import { archiveGroups } from "../../apps/desktop/src/renderer/settings/data/archive-order";
import { parseBrowseList } from "../../apps/desktop/src/renderer/settings/browser/browser-preview";
import { previewAddress, previewPath } from "../../apps/desktop/src/renderer/settings/extensions/connection-preview";
import { reviewHooks, hookChanges, overlaps } from "../../apps/desktop/src/renderer/settings/host/hook-report";
import {
  serverIssue,
  blank,
  selectedTransport,
  type Server,
} from "../../apps/desktop/src/renderer/settings/extensions/mcp-preview";
import { storageEstimate } from "../../apps/desktop/src/renderer/data/storage-estimate";

/** 验证桌面 IPC 与实际调用方共用的偏好入口，不从内部子校验绕过协议。 */
function valid(data: unknown) {
  return request.safeParse({ op: "pref", data }).success;
}

test("TASK_0022 · 系统面板和目录选择只接受已知用途，拒绝自带路径或任意跳转", () => {
  for (const purpose of ["chat", "downloads", "worktrees", "mcp", "companions"])
    assert(request.safeParse({ op: "previewFolder", purpose }).success);
  for (const target of ["notifications", "microphone", "input"])
    assert(request.safeParse({ op: "showSystemSettings", target }).success);
  for (const cmd of [
    { op: "previewFolder", purpose: "account" },
    { op: "previewFolder", purpose: "mcp", path: "/demo" },
    { op: "showSystemSettings", target: "file:///demo" },
    { op: "showSystemSettings", target: "input", url: "https://example.org" },
  ])
    assert(!request.safeParse(cmd).success);
});

test("TASK_0022 · 窗口快捷键允许多项解绑，转移须同时释放旧绑定，保留键不能抢占", () => {
  const bindings = { ...shortcutDefaults, settings: "Mod+F", findChat: "", newChat: "" };
  assert(valid({ bindings }));
  assert(!valid({ bindings: { ...bindings, findChat: "Mod+F" } }));
  assert(!valid({ bindings: { ...bindings, settings: "Mod+W" } }));
  assert(!valid({ bindings: { ...bindings, settings: " " } }));
  assert(!valid({ bindings: { settings: "" } }));
});

test("TASK_0022 · 离散预设的每种值均可写入，路径、任意字符串与错配类型被拒绝", () => {
  for (const key of draftFlags)
    for (const value of [true, false]) assert(valid({ preferenceDrafts: { [key]: value } }), key);
  for (const [key, values] of Object.entries(draftChoices))
    for (const value of values) assert(valid({ preferenceDrafts: { [key]: value } }), key);
  for (const patch of [
    { password: "fake" },
    { tone: "/tmp/demo" },
    { speed: false },
    { memory: "true" },
    { server: true },
    { memory: true, command: "demo" },
  ])
    assert(!valid({ preferenceDrafts: patch }));
  for (const patch of [
    { contextByChat: { abc: true } },
    { showCustomPermissions: { remote: true } },
    { hiddenEfforts: ["low", "low"] },
    { hiddenEfforts: ["high "] },
    { interfaceSize: 11 },
    { interfaceSize: 19 },
    { branchPrefixDraft: "bad.." },
    { commitInstructions: "a\0" },
    { prInstructions: "x".repeat(6001) },
  ])
    assert(!valid(patch));
  assert(
    valid({
      interfaceSize: 12,
      showCustomPermissions: { local: true },
      commitInstructions: "完整\n{title}",
      prInstructions: "",
    }),
  );
});

test("TASK_0022 · 独立账号、会话和风格增量合并，显式跟随默认仅清除指定会话", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "orbit-prefs-"));
  const db = new Store(join(root, "hub.sqlite"));
  const engine = new Engine(db, {
    refresh() {},
    open() {},
    notify() {},
    async seal() {
      return "";
    },
    async unlock() {
      return "";
    },
  });
  t.after(() => {
    engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  const a = randomUUID(),
    b = randomUUID(),
    account = randomUUID();
  const patch = (data: unknown) => engine.handle(request.parse({ op: "pref", data }));
  await patch({
    contextByChat: { [a]: true },
    showCustomPermissions: { local: false },
    preferenceDrafts: { tone: "专业可靠" },
    commitInstructions: "保留\n{title}",
  });
  await patch({
    contextByChat: { [b]: false },
    showCustomPermissions: { [account]: true },
    preferenceDrafts: { warmth: "更多" },
    prInstructions: "审查范围",
  });
  const prefs = db.settings();
  assert.deepEqual(prefs.contextByChat, { [a]: true, [b]: false });
  assert.deepEqual(prefs.showCustomPermissions, { local: false, [account]: true });
  assert.deepEqual(prefs.preferenceDrafts, { tone: "专业可靠", warmth: "更多" });
  assert.equal(prefs.commitInstructions, "保留\n{title}");
  await patch({ contextByChat: { [a]: null }, commitInstructions: "" });
  assert.deepEqual(db.settings().contextByChat, { [b]: false });
  assert.equal(db.settings().commitInstructions, "");
  assert.equal(db.settings().prInstructions, "审查范围");
});

test("TASK_0022 · 更新时间独立于归档时间，同秒记录以 ID 稳定排序，分页保留分组总数", () => {
  const rows = [
    { id: "c", updated: 20, archivedAt: 100, projectId: "p" },
    { id: "b", updated: 50, archivedAt: 10, projectId: "p" },
    { id: "a", updated: 50, archivedAt: 11, projectId: "p" },
  ] as ChatThread[];
  const byUpdate = archiveGroups(rows, [], "updated", true, 2);
  assert.deepEqual(
    byUpdate[0].items.map((r) => r.id),
    ["a", "b"],
  );
  assert.equal(byUpdate[0].count, 3);
  assert.equal(archiveGroups(rows, [], "archived", false, 3)[0].items[0].id, "c");
  assert.equal(rows[0].id, "c");
});

test("TASK_0022 · 总占用排除重复目录、已包含的附件与备份回执，缺失与嵌套均提示下限", () => {
  const report: DiskReport = {
    scannedAt: 1,
    database: { path: "/db/hub.sqlite", bytes: 10 },
    protection: { count: 1, bytes: 2 },
    sessions: { path: "/saved", usage: { files: 1, bytes: 12, media: 9 } },
    trees: [{ id: "a", path: "/repo", chats: [], usage: { files: 1, bytes: 5, media: 0 } }],
    lastBackup: { bytes: 900, time: 1 },
  };
  assert.deepEqual(storageEstimate(report), { bytes: 29, partial: false });
  report.trees.push(
    { ...report.trees[0], path: "/repo/nested" },
    { ...report.trees[0], path: "/saved/" },
  );
  assert.deepEqual(storageEstimate(report), { bytes: 29, partial: true });
  report.database.bytes = undefined;
  report.trees = [];
  assert.deepEqual(storageEstimate(report), { bytes: 14, partial: true });
});

test("TASK_0022 · 手选浏览清单只保留可显示的来源和明确声明的访问类别", () => {
  const item = {
    title: "示例",
    url: "https://example.org/private",
    time: 1,
    agent: "yes",
    permissions: ["标签", 12],
  };
  const { result, skipped, duplicate } = parseBrowseList({
    history: [
      item,
      item,
      { ...item, agent: true },
      { url: "https://demo@example.org" },
      { url: "file:///tmp/rejected" },
      { url: "https://example.org/?key=hidden" },
    ],
    passwords: [{ demo: "never-persist" }],
  });
  assert.equal(skipped, 3);
  assert.equal(duplicate, 1);
  assert.equal(result.历史记录.length, 2);
  assert.equal(result.历史记录[0].origin, "https://example.org");
  assert.deepEqual(result.历史记录[0].permissions, ["标签"]);
  assert(!result.历史记录[0].agent);
  assert(result.历史记录[1].agent);
  assert.doesNotMatch(JSON.stringify(result), /private|hidden|never-persist/);
  assert.throws(() => parseBrowseList({ history: Array(2001).fill(item) }));
  assert.throws(() => parseBrowseList({ unrecognized: [] }));
});

test("TASK_0022 · MCP 候选地址、工作目录、变量和头字段按传输方式隔离", () => {
  for (const address of [
    "javascript:0",
    "https://x.test/a?user",
    "https://x.test/#a",
    "https://a@x.test",
    "http://demo.test",
    "https://x.test\\@foo",
  ])
    assert(!previewAddress(address, true));
  assert(previewAddress("http://[::1]:3030", true));
  assert(!previewAddress("http://localhost"));
  assert(previewAddress("https://demo.test/api"));
  assert(previewPath("C:\\workspace\\demo"));
  assert(!previewPath("C:\\workspace\\..\\demo"));
  assert(!previewPath("../demo"));
  const pair = (name: string, value = "abc") => ({ id: randomUUID(), name, value });
  const s: Server = {
    ...blank,
    name: "Example",
    command: "example",
    token: "TEST_KEY",
    url: "https://demo.test/api",
    auth: "Bearer",
    fields: {
      ...blank.fields,
      参数: [pair("--demo")],
      环境变量: [pair("DEMO")],
      传递变量: [pair("DEMO")],
      固定请求头: [pair("x-test")],
      环境请求头: [pair("X-Test", "TEST_KEY")],
    },
  };
  assert.match(serverIssue(s, ["example"]), /重复/);
  assert.match(serverIssue(s, []), /环境变量重复/);
  s.fields.传递变量 = [];
  assert.equal(serverIssue(s, []), "");
  const local = selectedTransport(s);
  assert.equal(local.url, "");
  assert.equal(local.token, "");
  assert.equal(local.fields.固定请求头.length, 0);
  s.mode = "流式 HTTP";
  assert.match(serverIssue(s, []), /请求头重复/);
  s.fields.环境请求头 = [pair("Authorization", "TEST_KEY")];
  assert.match(serverIssue(s, []), /重复/);
  s.fields.环境请求头 = [pair("X-Client", "1name")];
  assert.match(serverIssue(s, []), /环境变量名/);
  s.fields.环境请求头 = [];
  s.auth = "无";
  assert.equal(serverIssue(s, []), "");
  const remote = selectedTransport(s);
  assert.equal(remote.token, "");
  assert.equal(remote.command, "");
  assert.equal(remote.fields.参数.length, 0);
  assert.equal(remote.fields.环境变量.length, 0);
});

test("TASK_0022 · 钩子重审按声明位置识别敏感字段变化，不显示命令、参数或提示词", async () => {
  const source = (value: string) => [
    {
      name: "demo.json",
      text: JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              hooks: [
                { type: "command", command: "no-raw-command" },
                { type: "prompt", prompt: value },
                {
                  type: "mcp_tool",
                  server: "no-raw-server",
                  tool: "no-raw-tool",
                  arguments: { x: "no-raw-args" },
                },
              ],
            },
          ],
        },
      }),
    },
    { name: "config.toml", text: "[[hooks.PreToolUse]] # no-raw-title\n" },
  ];
  const before = await reviewHooks(source("no-raw-first")),
    after = await reviewHooks(source("no-raw-second"));
  assert(overlaps(before.reports, before.reports[0]));
  assert.doesNotMatch(JSON.stringify(after.reports), /no-raw/);
  assert.equal(hookChanges(before, before).size, 0);
  const delta = hookChanges(before, after);
  assert.equal(delta.size, 1);
  const lines = delta.get("1 · demo.json")!;
  assert.equal(lines.length, 1);
  assert.match(lines[0], /hooks\.PreToolUse\[0\]\.hooks\[1\].*已隐藏/);
  assert.doesNotMatch(lines[0], /no-raw/);
});
