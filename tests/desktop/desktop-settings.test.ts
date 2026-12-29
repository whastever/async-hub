import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import {
  request,
  prefs,
  shortcutDefaults,
  shortcutIssue,
  noticeAvailable,
  defaultPolicy,
  activeTemplate,
  branchIssue,
  defaults,
  emptyTemplates,
  normalizedName,
  personalText,
  renderGit,
  reviewText,
  snippet,
  trustedOrigin,
  type DesktopReplies,
  type Request,
  type Result,
  type TemplateRequest,
  type ReviewReplies,
  type VoiceResult,
} from "../../packages/protocol/src";
import { browserAction } from "../../apps/desktop/src/main/app/reply-actions";
import { Dictation } from "../../apps/desktop/src/main/voice/dictation";
import { Engine } from "../../apps/engine/src/engine";
import { Store } from "../../apps/engine/src/store";
import { directoryUsage } from "../../apps/engine/src/data/directory-usage";
import { identity } from "../../apps/engine/src/development/project-folders";

test("桌面设置 · 旧偏好仍可读取，保留键、重复键、路径与越界值被拒绝", () => {
  const valid = (data: unknown) => request.safeParse({ op: "pref", data }).success;
  assert(valid(prefs));
  assert(valid({ bindings: shortcutDefaults }));
  assert(valid({ sendKey: "multiline", density: "roomy", hooks: { review: "banner" } }));
  for (const key of ["Mod+Q", "Mod+C", "Mod+Shift+K", "Ctrl+Shift+J", "Mod+Shift+O"])
    assert(shortcutIssue(key));
  for (const data of [
    { bindings: { ...shortcutDefaults, newChat: "Mod+K" } },
    { bindings: { ...shortcutDefaults, findChat: "Mod+X" } },
    { zoom: "500" },
    { codeFont: "arial; url(file:)" },
    { hooks: { approval: "script" } },
    { hooks: { shell: "record" } },
    { chatApproval: "true" },
    { voiceLanguage: "custom" },
  ])
    assert(!valid(data));
  for (const op of ["treeCheck", "diskReport", "desktopPulse"])
    assert(!request.safeParse({ op, path: "." }).success);
  const rule = { ...defaultPolicy, quietFrom: "23:00", quietTo: "07:00" };
  assert(!noticeAvailable(rule, new Date(2025, 1, 2, 23, 0).getTime()));
  assert(noticeAvailable(rule, new Date(2025, 1, 3, 7, 0).getTime()));
});

test("桌面设置 · 统计不穿越链接，外盘不可用不报零，保留数据库与备份边界", async (t) => {
  const temp = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "orbit-storage-test-")));
  const profile = join(temp, "profile");
  const drive = join(temp, "drive");
  fs.mkdirSync(profile);
  fs.mkdirSync(drive);
  const db = new Store(join(profile, "hub.sqlite"));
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
    fs.rmSync(temp, { recursive: true, force: true });
  });
  const report = () =>
    engine.handle({ op: "diskReport" }) as Promise<import("../../packages/protocol/src").DiskReport>;
  const empty = await report();
  assert.equal(empty.sessions.usage?.bytes, 0);
  assert(empty.database.bytes);
  const { path } = db.chatStorage("pick", drive);
  fs.writeFileSync(join(path, "log"), "1234");
  fs.mkdirSync(join(path, "attachments"));
  fs.writeFileSync(join(path, "attachments", "img"), "567");
  fs.linkSync(join(path, "log"), join(path, "other"));
  fs.symlinkSync(
    profile,
    join(path, "external"),
    process.platform === "win32" ? "junction" : "dir",
  );
  assert.deepEqual((await report()).sessions.usage, { files: 2, bytes: 7, media: 3 });
  assert(
    (await directoryUsage(path, identity(path), { left: 0, until: Date.now() + 1000 }))?.incomplete,
  );
  fs.renameSync(path, path + "-disconnected");
  fs.mkdirSync(path);
  assert.equal((await report()).sessions.usage, undefined);
});

/** 只用内存数据库和合成连接，模板装入、移除和校验经过同一协议入口。 */
function settingsFixture(t: import("node:test").TestContext) {
  const db = new Store(":memory:");
  const engine = new Engine(db, {
    refresh() {},
    open: assert.fail,
    notify() {},
    async seal() {
      return "";
    },
    async unlock() {
      return "";
    },
  });
  t.after(() => engine.close());
  /** 每次写入都通过运行时协议，避免测试绕过桌面校验。 */
  async function call<
    T extends
      | TemplateRequest
      | Extract<
          Request,
          {
            op:
              | "chatProject"
              | "chatRemoveProject"
              | "reviewList"
              | "capPreview"
              | "capInstall"
              | "capIndex"
              | "repoRemove";
          }
        >,
  >(m: T, path?: string): Promise<Result<T>> {
    return (await engine.handle(request.parse(m), path)) as Result<T>;
  }
  return { db, engine, call };
}

test("桌面设置 · 个人偏好与项目覆盖隔离，防旧修订覆盖，删除项目清理本机模板", async (t) => {
  const { call } = settingsFixture(t);
  const project = await call({ op: "chatProject", name: "示例", pinned: false });
  const global = await call({
    op: "templateSave",
    scope: "default",
    value: emptyTemplates.personal,
  });
  const override = await call({
    op: "templateSave",
    scope: project,
    value: { ...emptyTemplates.personal, language: "简体中文", extra: "先列证据" },
  });
  const rows = await call({ op: "templates", kind: "personal" });
  assert.deepEqual(activeTemplate(rows), global);
  assert.deepEqual(activeTemplate(rows, project), override);
  assert.equal(activeTemplate(rows, randomUUID())?.value.kind, "personal");
  assert(override.value.kind === "personal" && personalText(override.value).includes("先列证据"));
  await assert.rejects(
    call({ op: "templateSave", scope: project, value: emptyTemplates.personal }),
    /已变更/,
  );
  await assert.rejects(
    call({ op: "templateReset", scope: project, kind: "personal", revision: global.revision }),
    /已变更/,
  );
  await call({
    op: "templateReset",
    scope: project,
    kind: "personal",
    revision: override.revision,
  });
  assert.deepEqual(
    activeTemplate(await call({ op: "templates", kind: "personal" }), project),
    global,
  );
  await call({ op: "templateSave", scope: project, value: emptyTemplates.git });
  await call({ op: "templateSave", scope: project, value: emptyTemplates.personal });
  await call({ op: "chatRemoveProject", id: project });
  assert.deepEqual(await call({ op: "templates", kind: "git" }), []);
  assert.deepEqual(await call({ op: "templates", kind: "personal" }), [global]);
  await assert.rejects(
    call({ op: "templateSave", scope: project, value: emptyTemplates.git }),
    /未找到/,
  );
  await assert.rejects(
    call({ op: "templateSave", scope: project, value: emptyTemplates.review }),
    /未找到/,
  );
});

test("桌面设置 · 同名本地仓库按编号保存 Git 模板，解除关联不影响其他仓库", async (t) => {
  const { call, db } = settingsFixture(t);
  const [one, two] = [randomUUID(), randomUUID()];
  for (const id of [one, two]) {
    db.putRecord("repo", id, { id, name: "示例" });
    await call({ op: "templateSave", scope: "repo:" + id, value: emptyTemplates.git });
  }
  await assert.rejects(
    call({ op: "templateSave", scope: "repo:" + one, value: emptyTemplates.personal }),
    /未找到/,
  );
  await call({ op: "repoRemove", id: one });
  assert.deepEqual(
    (await call({ op: "templates", kind: "git" })).map((r) => r.scope),
    ["repo:" + two],
  );
  await assert.rejects(
    call({ op: "templateSave", scope: "repo:" + one, value: emptyTemplates.git }),
    /未找到/,
  );
});

test("桌面设置 · 评审模板绑定具体角色修订，同名项目跨账号隔离，Git 文本只替换一次", async (t) => {
  const { db, engine, call } = settingsFixture(t);
  for (let i = 1; i <= 2; i++) {
    const c = {
      id: randomUUID(),
      user: "user" + i,
      uid: String(i),
      authId: randomUUID(),
      s: 0 as const,
      host: "https://example.test",
      name: "git" + i,
      tested: 1,
    };
    db.putAuth({ ...c, id: c.authId, cipher: "" });
    db.putConn(c);
    const task = engine.save({ ...defaults, name: "任务" + i, conn: c.id });
    db.replace(
      task,
      [1, 2].map((n) => ({
        s: 0 as const,
        key: "7:" + n,
        repo: "web",
        code: "!" + n,
        title: "示例",
        url: "",
        status: "开放",
        who: "作者",
        updated: "",
        sha: "S1",
        to: "main",
      })),
    );
  }
  const index: ReviewReplies["reviewList"] = await call({ op: "reviewList" });
  const keys = index.targets.map((item) => item.projectKey!);
  assert.equal(keys.length, 4);
  assert.equal(new Set(keys).size, 2);
  const first = index.targets[0];
  const other = index.targets.find((x) => x.account !== first.account)!;
  assert.notEqual(first.projectKey, other.projectKey);
  const { id, version } = index.roles[0];
  const value = { ...emptyTemplates.review, role: { id, version }, extra: "检查分页" };
  const saved = await call({ op: "templateSave", scope: first.projectKey!, value });
  const list: DesktopReplies["templates"] = await call({ op: "templates", kind: "review" });
  assert.equal(activeTemplate(list, other.projectKey), undefined);
  assert.equal(activeTemplate(list, first.projectKey)?.revision, saved.revision);
  assert.match(reviewText(value), /测试缺口[\s\S]*检查分页/);
  await assert.rejects(
    call({ op: "templateSave", scope: "default", value: { ...value, role: { id, version: 99 } } }),
    /角色修订/,
  );
  await assert.rejects(
    call({ op: "templateSave", scope: keys[0], value: emptyTemplates.personal }),
    /项目/,
  );
  const values = {
    id: "TASK-1",
    scope: "ui",
    type: "fix",
    title: "修复 {project}",
    project: "示例",
    slug: "demo",
    tests: "验证",
  };
  assert.equal(renderGit(emptyTemplates.git.commit, values), "fix(ui): 修复 {project}");
  assert.equal(renderGit(emptyTemplates.git.branch, values), "fix/TASK-1-demo");
  assert.equal(branchIssue("fix/TASK-1-demo"), "");
  for (const bad of ["a b", "../a", "@{x}", "-main", "week1.lock", "test/", "a//b"])
    assert(branchIssue(bad));
});

test("桌面设置 · 外部导入检查正文和重名，原生技能票据安装时再次检查同名", async (t) => {
  const { call } = settingsFixture(t);
  const item = { name: "AGENTS.md", text: "先列证据" };
  assert.equal(normalizedName("Ａgents.MD"), "agents.md");
  for (const v of [
    { ...item, text: "" },
    { ...item, name: "../a.md" },
    { ...item, text: "#! /bin/sh" },
    { ...item, text: "password=sample" },
    { ...item, auth: true },
    { ...item, text: "\0" },
  ])
    assert(!snippet.safeParse(v).success);
  assert(!request.safeParse({ op: "snippetImport", items: [{ ...item, execute: true }] }).success);
  const result = await call({
    op: "snippetImport",
    items: [item, { name: "agents.md", text: "另一份" }],
  });
  assert.deepEqual(
    result.map((r) => r.status),
    ["已导入", "重名跳过"],
  );
  assert.equal((await call({ op: "snippets" }))[0].text, item.text);
  const [{ id }] = await call({ op: "snippets" });
  await call({ op: "snippetRemove", id });
  assert.deepEqual(await call({ op: "snippets" }), []);
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "orbit-skill-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  /** 用临时文件模拟两次独立的系统选取。 */
  async function preview(name: string) {
    const path = join(root, name + ".md");
    fs.writeFileSync(path, "---\nname: 合成指令\ndescription: 安全示例\n---\n" + name);
    return (await call({ op: "capPreview", from: { kind: "single" } }, path))!.ticket;
  }
  const a = await preview("first"),
    b = await preview("second");
  await call({ op: "capInstall", ticket: a, skipExisting: true });
  await assert.rejects(call({ op: "capInstall", ticket: b, skipExisting: true }), /重名/);
  assert.equal(
    (await call({ op: "capIndex" })).skills.filter((s) => s.name === "合成指令").length,
    1,
  );
});

test("桌面设置 · 普通网页精确匹配来源，禁止认证信息、子域冒用及静默打开", () => {
  const host = "https://git.example.com";
  const policy = { browserMode: "trusted" as const, trustedSites: [host] };
  assert.equal(trustedOrigin(" HTTPS://Git.Example.COM:443/ "), host);
  assert.equal(browserAction(host + "/ok", policy).href, host + "/ok");
  assert.match(browserAction(host, policy).title, /git\.example\.com/);
  assert(browserAction(host, { browserMode: "copy" }).copy);
  for (const bad of [
    host + ":44",
    "https://x.git.example.com",
    host + ".bad",
    "http://git.example.com",
    "https://user@git.example.com",
    "file:///a",
    "https://git.example.com\\@bad.org",
  ])
    assert.throws(() => browserAction(bad, policy));
  for (const bad of [
    host + "?a",
    host + "/x",
    "http://a",
    "https://*.local",
    "https://a@b",
    "https://a%2ebe",
    "file:///x",
  ])
    assert.equal(trustedOrigin(bad), "");
  assert(!request.safeParse({ op: "pref", data: { trustedSites: [host, host] } }).success);
  assert(!request.safeParse({ op: "captureOrbit", window: 42 }).success);
});

test("桌面设置 · 听写默认关闭，编号隔离，手动停止、失联释放与超时收尾不留转写", () => {
  let clock = 1,
    state: VoiceResult["state"] = "idle",
    opens = 0,
    stops = 0,
    closes = 0;
  const dictation = new Dictation(
    () => ({
      run(action) {
        if (action === "start") {
          opens++;
          state = "listening";
        }
        if (action === "stop") {
          stops++;
          state = "finishing";
        }
        if (action === "cancel") {
          closes++;
          state = "idle";
        }
        return { state, text: state !== "idle" ? "合成示例" : "", permission: "ready" };
      },
    }),
    () => clock,
  );
  const id = randomUUID(),
    start = { op: "dictation", action: "start", id } as const;
  assert.throws(() => dictation.handle(start, prefs), /请先/);
  assert(!request.safeParse({ ...start, source: "other" }).success);
  assert.equal(dictation.access("status"), "ready");
  assert.equal(opens, 0);
  const config = { ...prefs, voiceInput: true };
  assert.equal(dictation.handle(start, config).state, "listening");
  assert.throws(() => dictation.handle(start, config), /已有/);
  assert.equal(dictation.handle({ ...start, action: "read", id: randomUUID() }).text, "");
  clock += 4000;
  dictation.check();
  assert.equal(closes, 1);
  assert.equal(dictation.handle({ ...start, action: "read" }).text, "");
  dictation.handle(start, config);
  for (let i = 0; i < 55; i++) {
    clock += 1000;
    dictation.handle({ ...start, action: "read" });
    dictation.check();
  }
  assert.equal(stops, 1);
  clock += 3600;
  assert.deepEqual(dictation.handle({ ...start, action: "read" }), {
    state: "done",
    text: "合成示例",
  });
  assert.equal(closes, 2);
  dictation.handle(start, config);
  dictation.handle({ ...start, action: "stop" });
  assert.equal(stops, 2);
  dictation.handle({ ...start, action: "cancel" });
  assert.equal(closes, 3);
});
