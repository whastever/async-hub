import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../apps/engine/src/store";
import { Engine } from "../../apps/engine/src/engine";
import {
  request,
  type ChatRequest,
  type ImportKind,
  type ImportState,
} from "../../packages/protocol/src";
import { importDraft, importIssue } from "../../packages/protocol/src/settings/import-drafts";
import { blank } from "../../packages/protocol/src/extensions/server-settings";

/** 只允许临时数据库中的候选和本机审核操作，凭据库、网络与外部打开均不使用。 */
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "orbit-candidates-"));
  const db = new Store(join(root, "hub.sqlite"));
  const engine = new Engine(db, {
    /** 隔离引擎无桌面，无需刷新。 */
    refresh() {},
    /** 候选不允许打开外部应用。 */
    open() {
      assert.fail();
    },
    /** 核对不得发布系统通知。 */
    notify() {
      assert.fail();
    },
    /** 预填前禁止写入凭据。 */
    async seal() {
      return assert.fail();
    },
    /** 不迁移或解密旧凭据。 */
    async unlock() {
      return assert.fail();
    },
  });
  t.after(() => {
    engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  /** 与预加载层共用协议校验路径。 */
  const route = async (action: Extract<ChatRequest, { op: "dataImport" }>["action"]) =>
    (await engine.handle(request.parse({ op: "dataImport", action }))) as ImportState;
  /** 通过业务导入流程创建合成示例，避免直接写入内部表。 */
  const add = (category: ImportKind, name: string, value: unknown) =>
    route({
      kind: "file",
      source: "手选文件",
      category,
      name,
      text: typeof value === "string" ? value : JSON.stringify(value),
    });
  return { db, route, add };
}

test("导入复核 09.02.05、08 · 仅用户转入项可核对，保留版本、事件和匹配条件，不继承信任", async (t) => {
  const { db, route, add } = fixture(t);
  const source = {
    plugins: {
      "demo@market": [
        { version: "1.0.1", enabled: true },
        { version: "2.0.0", token: "ignored" },
      ],
    },
  };
  const plugins = await add("插件", "installed_plugins.json", source);
  assert.equal(plugins.records.length, 2);
  assert(
    plugins.records.every(
      (r) =>
        r.name === "demo@market" && r.source === "手选文件 / installed_plugins.json" && !r.review,
    ),
  );
  const current = plugins.records.find((r) => r.detail.includes("2.0.0"))!;
  const row = (
    await add("钩子", "hooks.json", {
      hooks: {
        After: [
          {
            matcher: "Edit|Read",
            hooks: [
              { command: "echo test", trusted: true },
              { type: "mcp_tool", arguments: "ignored" },
            ],
          },
        ],
      },
    })
  ).records.find((r) => r.category === "钩子")!;
  assert.equal(row.name, "After");
  assert.match(row.detail, /匹配 · Edit\|Read\necho test/);
  assert.match(row.detail, /MCP 工具/);
  assert(!JSON.stringify(await route({ kind: "read" })).includes("ignored"));
  assert.deepEqual((await route({ kind: "queue", category: "插件" })).records, []);
  assert.deepEqual((await route({ kind: "queue", category: "钩子" })).records, []);
  const hook = { id: row.id, kind: "review", category: "钩子" } as const;
  await assert.rejects(route({ ...hook, status: "已核对" }));
  await assert.rejects(route({ ...hook, status: "待核对", category: "插件" }));
  await route({ ...hook, status: "待核对" });
  await route({ kind: "review", id: current.id, category: "插件", status: "待核对" });
  assert.equal((await add("插件", "installed_plugins.json", source)).records.length, 3);
  assert.deepEqual((await route({ kind: "queue", category: "插件" })).records, [
    { ...current, review: "待核对" },
  ]);
  await route({ ...hook, status: "已核对" });
  assert.deepEqual((await route({ kind: "queue", category: "钩子" })).records, [
    { ...row, review: "已核对" },
  ]);
  await route({ ...hook, status: "撤回" });
  assert.deepEqual((await route({ kind: "queue", category: "钩子" })).records, []);
  assert.deepEqual(
    (await route({ kind: "read" })).records.find((r) => r.id === row.id),
    row,
  );
  await route({ kind: "remove", id: current.id });
  assert.deepEqual((await route({ kind: "queue", category: "插件" })).records, []);
  await assert.rejects(route({ ...hook, id: current.id, category: "插件", status: "已核对" }));
  await assert.rejects(route({ kind: "accept", id: row.id }));
  assert(
    !request.safeParse({ op: "dataImport", action: { ...hook, status: "待核对", trusted: true } })
      .success,
  );
  assert(
    !request.safeParse({
      op: "dataImport",
      action: { ...hook, status: "待核对", category: "命令" },
    }).success,
  );
  assert.deepEqual(db.settings().hooks, undefined);
});

test("导入复核 09.02.06 · MCP 预填只允许无认证地址或程序，排除凭据、参数、环境和旧身份", async (t) => {
  const { add, route } = fixture(t);
  const credentials = {
    id: "ignored",
    headers: { Authorization: "ignored" },
    token: "ignored",
    args: ["ignored"],
    env: { KEY: "ignored" },
    auth: "OAuth",
    directory: "ignored",
  };
  const { records } = await add("MCP 服务器", "mcp.json", {
    mcpServers: {
      web: { ...credentials, name: "web", url: "https://demo.invalid/task" },
      stdio: { ...credentials, name: "stdio", command: "/tmp/tool" },
    },
  });
  assert(!JSON.stringify(records).includes("ignored"));
  const web = records.find((r) => r.name === "web")!;
  assert.deepEqual(importDraft(web), {
    kind: "MCP 服务器",
    initial: { ...blank, name: "web", mode: "流式 HTTP", url: "https://demo.invalid/task" },
  });
  assert.deepEqual(importDraft(records.find((r) => r.name === "stdio")!), {
    kind: "MCP 服务器",
    initial: { ...blank, name: "stdio", command: "/tmp/tool" },
  });
  for (const detail of [
    "HTTP · http://demo.invalid",
    "HTTP · https://secret@demo.invalid",
    "HTTP · https://demo.invalid/?key=value",
    "STDIO · echo hidden",
    "STDIO · /tmp/tool;exit",
  ]) {
    assert.throws(() => importDraft({ ...web, detail }));
  }
  await assert.rejects(route({ kind: "accept", id: web.id }));
});

test("导入复核 09.02.07、09 · 角色和命令转全新本机草稿，排除模型、旧版本和权限", async (t) => {
  const { add, db, route } = fixture(t);
  const { records } = await add("智能体", "agents.json", {
    agents: [
      {
        id: "reviewer",
        name: "核对",
        revision: 42,
        prompt: "复核字段",
        tools: ["模型"],
        model: "ignored",
        skills: ["ignored"],
      },
    ],
  });
  const r = records[0],
    d = importDraft(r);
  assert(d.kind === "智能体");
  assert.notEqual(d.initial.id, "reviewer");
  assert.deepEqual(d.initial, {
    id: d.initial.id,
    name: "核对",
    duty: "复核字段",
    format: "",
    verification: "",
    tools: [],
    skills: [],
  });
  const next = importDraft(r);
  assert(next.kind === "智能体");
  assert.notEqual(next.initial.id, d.initial.id);
  const result = await add(
    "命令",
    "commands.md",
    "---\nname: 检查\nallowed-tools: ignored\nmodel: ignored\n---\n核对字段和证据",
  );
  assert(!JSON.stringify(result.records).includes("ignored"));
  const c = result.records.find((v) => v.category === "命令")!;
  const skill = importDraft(c);
  assert(skill.kind === "技能");
  assert.equal(skill.initial.version, 0);
  assert.equal(skill.initial.instructions, "核对字段和证据");
  assert.equal(skill.initial.name, "检查");
  assert.deepEqual(skill.initial.tools, ["人工举证"]);
  assert.deepEqual(skill.initial.needs, []);
  assert.equal(db.records("agent").length, 0);
  assert.equal((await route({ kind: "read" })).records.length, 2);
  for (const detail of [
    "curl -H X-Sensitive:ignored",
    "run --token ignored",
    "token=ignored",
    "https://host.invalid/?k=ignored",
    "[已隐藏]",
  ]) {
    assert(importIssue({ ...c, detail }));
    assert.throws(() => importDraft({ ...c, detail }));
  }
  const unsafe = (
    await add("命令", "commands.json", { commands: { other: "run --token ignored" } })
  ).records.find((v) => v.name === "other")!;
  assert(!unsafe.detail.includes("ignored"));
  assert.throws(() => importDraft(unsafe));
});
