import {
  appView,
  viewSections,
} from "../../apps/engine/src/extensions/mcp-view";
import { configProblem } from "../../apps/engine/src/codex/codex";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { Store } from "../../apps/engine/src/store";
import { Engine } from "../../apps/engine/src/engine";
import { identity } from "../../apps/engine/src/development/project-folders";
import { standalone } from "../../apps/engine/src/chat/standalone-chat";
import {
  describeConfiguration,
  handlerRows,
} from "../../apps/engine/src/settings/host-settings";
import {
  openDocument,
  terminalSpec,
  spaceAction,
} from "../../apps/desktop/src/main/system/local-actions";
import {
  request,
  type HostOverview,
  type HostProfile,
  type ChatThread,
  type ChatTurn,
} from "../../packages/protocol/src";
import {
  blank,
  type ServerResult,
  type ServerCommand,
} from "../../packages/protocol/src/extensions/server-settings";
import type { RuntimeResult } from "../../packages/protocol/src/settings/host-settings";
/** 临时主机和用途绑定的加密替身，不读取在用登录目录。 */
function sample(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orbit-local-")));
  const old = process.env.CODEX_HOME;
  process.env.CODEX_HOME = root;
  mkdirSync(join(root, "profile"));
  const path = join(root, "profile", "test.db");
  const vault = new Map<string, string>();
  const db = new Store(path),
    engine = new Engine(db, {
      refresh() {},
      open() {},
      notify() {},
      async seal() {
        return "";
      },
      async unlock() {
        return "";
      },
      async chatVault(action, key, value) {
        if (action === "seal") {
          const id = randomUUID();
          vault.set(key + id, value);
          return id;
        }
        return vault.get(key + value)!;
      },
    });
  t.after(() => {
    engine.close();
    if (old === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = old;
    rmSync(root, { recursive: true, force: true });
  });
  /** 与主进程一样，逐次调用必须先取得本次对话框的票据。允许传显式旧票据验证拒绝路径。 */
  const mcp = async (action: ServerCommand["action"], approval?: string) => {
    const cmd = request.parse({ op: "localMcp", action });
    if (!approval && action.kind === "run") {
      const preview = (await engine.handle(cmd, "preview")) as ServerResult;
      assert.ok(preview.ticket);
      approval = "approved-mcp:" + preview.ticket;
    }
    return engine.handle(
      cmd,
      approval ?? "confirmed-mcp",
    ) as Promise<ServerResult>;
  };
  return { root, engine, db, path, mcp };
}
test("预设历史不能自动获得权限，修改一个字段仅启用本次选择", async (t) => {
  const { engine, db } = sample(t);
  db.setPrefs({
    ...db.settings(),
    preferenceDrafts: {
      memory: true,
      toolMemory: true,
      plugins: true,
      compress: true,
    },
  });
  await engine.handle(
    request.parse({
      op: "pref",
      data: { preferenceDrafts: { tone: "专业可靠" } },
    }),
  );
  assert.deepEqual(db.settings().appliedPreferences, { tone: "专业可靠" });
  await engine.handle(
    request.parse({
      op: "pref",
      data: { preferenceDrafts: { plugins: false } },
    }),
  );
  assert.deepEqual(db.settings().appliedPreferences, {
    tone: "专业可靠",
    plugins: false,
  });
  assert.equal(db.settings().preferenceDrafts?.compress, true);
});
test("AGENTS 覆盖、并发修改、符号链接、外部写确认和本机预览", async (t) => {
  const { root, engine } = sample(t);
  const source = () =>
    engine.handle({
      op: "hostProfile",
      host: "local",
      action: { kind: "source" },
    }) as Promise<HostProfile>;
  const path = join(root, "AGENTS.md"),
    override = join(root, "AGENTS.override.md");
  writeFileSync(path, "原文");
  writeFileSync(override, " ");
  const p = (await source()).source!;
  assert.equal(p.path, path);
  const write = {
    op: "hostProfile",
    host: "local",
    action: { kind: "write", revision: p.revision, text: "新文本" },
  } as const;
  await assert.rejects(engine.handle(write), /确认/);
  await engine.handle(write, "confirmed-agents");
  assert.equal(readFileSync(path, "utf8"), "新文本");
  writeFileSync(override, "外部变化");
  await assert.rejects(engine.handle(write, "confirmed-agents"), /变化/);
  assert.equal((await source()).source?.text, "外部变化");
  assert.deepEqual(await openDocument(path, "Orbit", async () => "禁止外发"), {
    text: "新文本",
  });
  rmSync(override);
  symlinkSync(path, override);
  await assert.rejects(source(), /普通文件/);
  await assert.rejects(
    openDocument("a.command", "系统默认应用", async () => "禁止外发"),
    /格式/,
  );
});
test("配置诊断只返回 TOML 名称和行列，不回显路径、令牌或非法内容", () => {
  assert.equal(
    configProblem(
      "failed to read configuration layers: /private/test/config.toml:2:18: invalid secret",
    )?.message,
    "config.toml 解析失败 · 第 2 行，第 18 列",
  );
  assert.equal(
    configProblem("TOML parse error at line 35, column 12")?.message,
    "配置文件 解析失败 · 第 35 行，第 12 列",
  );
  assert.equal(configProblem("unrelated error:42:1: secret"), undefined);
});

test("配置与钩子仅投影白名单，内容、主机、插件和管理员限制可独立撤销信任", () => {
  const cfg = describeConfiguration(
    { layers: [], policy: [], domains: [] } as unknown as HostOverview,
    {
      layers: [
        {
          name: { type: "user" },
          config: {
            model: "first",
            password: "omitted",
            permissions: {
              work: { network: { domains: { "example.test": "deny" } } },
            },
          },
        },
      ],
      config: {
        default_permissions: "work",
        permissions: {
          work: {
            file_system: { private: { nested: "deny", another: "read" } },
            network: { enabled: true, allow_local_binding: false },
          },
        },
        sandbox_mode: "workspace-write",
        sandbox_workspace_write: { network_access: false },
      },
    },
    {
      requirements: {
        allowedWebSearchModes: ["disabled"],
        network: { allowLocalBinding: true, allowedDomains: ["local.test"] },
      },
    },
  );
  assert.doesNotMatch(JSON.stringify(cfg), /omitted/);
  assert.equal(cfg.domains.length, 2);
  assert.match(cfg.local, /允许/);
  assert.match(cfg.network, /关闭/);
  assert.match(cfg.local, /不允许直接绑定/);
  assert.match(cfg.layers.join(" "), /read × 1.*deny × 1/);
  assert.doesNotMatch(JSON.stringify(cfg), /private|nested|another/);
  assert.deepEqual(cfg.allowed, ["disabled"]);
  const hooks = (currentHash: string, source = "plugin") => ({
    data: [
      {
        warnings: ["hidden"],
        hooks: [
          {
            key: "one",
            source,
            sourcePath: "/sample/config.toml",
            handlerType: "prompt",
            eventName: "stop",
            enabled: true,
            currentHash,
            command: "hidden",
          },
        ],
      },
    ],
  });
  const h = handlerRows(hooks("a"), "home", [], true, false);
  const ids = [h.rows[0].id];
  assert.equal(h.warnings, 1);
  assert.doesNotMatch(JSON.stringify(h), /hidden/);
  assert.equal(
    handlerRows(hooks("a"), "home", ids, true, false).rows[0].approved,
    true,
  );
  for (const row of [
    handlerRows(hooks("b"), "home", ids, true, false),
    handlerRows(hooks("a"), "other", ids, true, false),
    handlerRows(hooks("a"), "home", ids, false, false),
    handlerRows(hooks("a"), "home", ids, true, true),
    handlerRows(hooks("a", "unknown"), "home", ids, true, false),
  ])
    assert.equal(row.rows[0].approved, false);
});
test("资料链接分流、终端选择及登记解释器的显式运行", async (t) => {
  const { engine } = sample(t);
  assert.match(
    spaceAction("https://demo.sharepoint.com/a.docx", {
      spaceFile: "桌面应用",
    })!.target,
    /^ms-word:ofv/,
  );
  assert.equal(
    spaceAction("https://sharepoint.com.evil.test/a.docx", {
      spaceFile: "桌面应用",
    }),
    undefined,
  );
  assert.equal(
    spaceAction("https://docs.google.com/document/d/demo", {
      spaceFile: "Orbit",
    })?.embedded,
    true,
  );
  assert.equal(
    spaceAction("https://user@demo.sharepoint.com/a.docx", {
      spaceFile: "Orbit",
    }),
    undefined,
  );
  assert.match(
    terminalSpec({ runtime: "WSL" }, "echo ok", "win32").exe,
    /wsl\.exe/,
  );
  assert.equal(
    terminalSpec({ shell: "zsh" }, "echo ok", "darwin").exe,
    "/bin/zsh",
  );
  const base = { op: "workspaceRuntime", host: "local" } as const;
  const info = (await engine.handle(
    { ...base, action: { kind: "install", runtime: "Node.js" } },
    realpathSync(process.execPath),
  )) as RuntimeResult;
  assert.equal(info.items[0].version, process.version);
  const cmd = {
    ...base,
    action: {
      kind: "run",
      runtime: "Node.js",
      code: "console.log(7*6)",
      stamp: info.items[0].stamp,
    },
  } as const;
  await assert.rejects(engine.handle(cmd), /授权/);
  assert.equal(
    ((await engine.handle(cmd, "confirmed-runtime")) as RuntimeResult).output,
    "42",
  );
  await engine.handle({
    ...base,
    action: { kind: "disable", runtime: "Node.js" },
  });
  await assert.rejects(engine.handle(cmd, "confirmed-runtime"), /授权/);
});
test("MCP STDIO 保存不启动，参数有序、目录与环境隔离，重连、替换和清除均核对版本", async (t) => {
  const { root, mcp, db } = sample(t);
  const script = join(root, "mcp.cjs");
  writeFileSync(
    script,
    'require("node:readline").createInterface({input:process.stdin}).on("line",line=>{const {id,params}=JSON.parse(line);if(!id)return;const result=id===1?{protocolVersion:"2025-06-18",capabilities:{tools:{}}}:id===2?{tools:[{name:"probe",_meta:{ui:{resourceUri:"ui://probe/main"}}}]}:id===4?{contents:[{uri:params.uri,mimeType:"text/html;profile=mcp-app",text:"<details open><summary>示例</summary><p>ok</p><script>never()</script><img src=remote></details>"}]}:{content:[{type:"text",text:[...process.argv.slice(2),process.env.ONLY==="fixed",process.env.CODEX_HOME===process.cwd(),process.env.HOME===undefined,params.arguments.item].join("/")}],structuredContent:{ok:true,secret:"omit",nested:{credential:"omit"},leak:process.env.ONLY}};console.log(JSON.stringify({id,jsonrpc:"2.0",result}))})',
  );
  const pair = (name: string, value = "") => ({
    id: randomUUID(),
    name,
    value,
  });
  const config = {
    ...blank,
    name: "demo",
    directory: root,
    command: process.execPath,
    fields: {
      ...blank.fields,
      参数: [pair(script), pair("a b"), pair("c")],
      环境变量: [pair("ONLY", "fixed")],
      传递变量: [pair("CODEX_HOME")],
    },
  };
  await assert.rejects(mcp({ kind: "save", config }, "none"), /确认/);
  const saved = await mcp({ kind: "save", config });
  const { id, version } = saved.servers[0],
    target = { id, version };
  assert.doesNotMatch(JSON.stringify(saved), /fixed|mcp\.cjs/);
  assert.deepEqual(saved.servers[0].tools, []);
  assert.deepEqual(
    (await mcp({ kind: "connect", ...target })).servers[0].tools,
    ["probe"],
  );
  const run = {
    kind: "run",
    ...target,
    tool: "probe",
    args: '{"item":"ok"}',
    interactive: true,
  } as const;
  await assert.rejects(mcp(run), /启用/);
  db.setPrefs({ ...db.settings(), appliedPreferences: { mcpApps: true } });
  const result = await mcp(run);
  assert.equal(result.output, "a b/c/true/true/true/ok");
  assert.deepEqual(result.sections, [
    {
      tag: "details",
      children: [
        { tag: "summary", children: ["示例"] },
        { tag: "p", children: ["ok"] },
      ],
    },
  ]);
  assert.equal(
    (await mcp({ ...run, interactive: undefined })).sections,
    undefined,
  );
  assert.deepEqual(result.rows, [
    ["ok", "true"],
    ["secret", "[已隐藏]"],
    ["nested", JSON.stringify({ credential: "[已隐藏]" })],
    ["leak", "[已隐藏]"],
  ]);
  assert.equal((await mcp({ kind: "reset" })).servers[0].checked, undefined);
  await assert.rejects(mcp(run), /变化/);
  const updated = (await mcp({ kind: "list" })).servers[0];
  const edited = (
    await mcp({
      kind: "save",
      config,
      replace: { id, version: updated.version },
    })
  ).servers[0];
  assert.equal(edited.id, id);
  assert.notEqual(edited.version, updated.version);
  assert.deepEqual(
    (await mcp({ kind: "remove", id, version: edited.version })).servers,
    [],
  );
});
test("MCP HTTP 仅向所选回环地址发头，拒绝重定向、缺失变量及重名头", async (t) => {
  const { root, mcp } = sample(t);
  let calls = 0,
    headers = true;
  const app = createServer(async (req, res) => {
    calls++;
    headers &&=
      req.headers.authorization === "Bearer " + root &&
      req.headers["x-test"] === "ok" &&
      req.headers["x-path"] === root;
    if (req.url === "/redirect") {
      res.writeHead(302, { location: "/next" }).end();
      return;
    }
    let text = "";
    for await (const c of req) text += c;
    const { id } = JSON.parse(text);
    if (!id) {
      res.writeHead(202).end();
      return;
    }
    const result =
      id === 1
        ? { protocolVersion: "2025-06-18", capabilities: { tools: {} } }
        : { tools: [{ name: "demo" }] };
    res
      .writeHead(200, { "content-type": "text/event-stream" })
      .end("data: " + JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n\n");
  });
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  t.after(() => {
    app.close();
  });
  const addr = app.address();
  assert.ok(addr && typeof addr !== "string");
  const url = "http://127.0.0.1:" + addr.port;
  const config = {
    ...blank,
    name: "demo",
    mode: "流式 HTTP" as const,
    url,
    auth: "Bearer",
    token: "CODEX_HOME",
    fields: {
      ...blank.fields,
      固定请求头: [{ id: randomUUID(), name: "X-Test", value: "ok" }],
      环境请求头: [{ id: randomUUID(), name: "X-Path", value: "CODEX_HOME" }],
    },
  };
  const { id, version } = (await mcp({ kind: "save", config })).servers[0];
  await mcp({ kind: "connect", id, version });
  assert(headers);
  assert.equal(calls, 3);
  assert(
    !request.safeParse({
      op: "localMcp",
      action: {
        kind: "save",
        config: {
          ...config,
          fields: {
            ...config.fields,
            固定请求头: [{ id: randomUUID(), name: "X-PATH", value: "bad" }],
          },
        },
      },
    }).success,
  );
  for (const [name, address, token] of [
    ["noenv", url, "ORBIT_MISSING_RUNTIME_ENV"],
    ["redirect", url + "/redirect", "CODEX_HOME"],
  ]) {
    const s = (
      await mcp({
        kind: "save",
        config: { ...config, name, url: address, token },
      })
    ).servers.find((row) => row.name === name)!;
    await assert.rejects(
      mcp({ kind: "connect", id: s.id, version: s.version }),
    );
  }
  assert.equal(calls, 4);
});
test("项目外聊天绑定独立目录，重启回读压缩记录，固定聊天不自动归档", async (t) => {
  const { db, root, path, engine } = sample(t);
  const parent = join(root, "storage");
  mkdirSync(parent);
  assert.throws(() =>
    standalone(db, "apply", JSON.stringify([parent, "过期目录"])),
  );
  const target = standalone(
    db,
    "apply",
    JSON.stringify([parent, identity(parent)]),
  );
  db.setPrefs({
    ...db.settings(),
    appliedPreferences: { compress: true, archiveAfter: "7 天" },
  });
  const updated = Date.now() - 10 * 86400000,
    id = randomUUID(),
    pin = randomUUID();
  const thread: ChatThread = {
    id,
    title: "演示",
    pinned: false,
    archived: false,
    createdAt: updated,
    updated,
    choice: {
      protocol: "codex",
      host: "codex://local",
      mode: "chat",
      model: "test",
      effort: "auto",
      providerId: randomUUID(),
    },
  };
  db.putRecord(
    "standalone-session",
    id,
    db.record("standalone-root", "current"),
  );
  db.putChatThread(thread);
  db.putChatThread({ ...thread, id: pin, pinned: true });
  const turn: ChatTurn = {
    id: randomUUID(),
    time: updated,
    choice: thread.choice,
    input: { text: "测试", files: [] },
    providerName: "demo",
    status: "已完成",
    reply: "一条记录",
  };
  db.putChatTurn(id, turn);
  standalone(db, "reset");
  assert.equal(standalone(db, "read"), "");
  engine.tick();
  assert(db.chatThread(id).archived);
  assert(!db.chatThread(pin).archived);
  await wait(40);
  engine.close();
  const next = new Store(path);
  try {
    assert.equal(next.chatTurns(id)[0].reply, "一条记录");
    next.putChatTurn(id, { ...turn, id: randomUUID(), reply: "二条记录" });
    const find = () =>
      readdirSync(target, { recursive: true, encoding: "utf8" }).find((f) =>
        f.endsWith(".jsonl.gz"),
      );
    for (let i = 0; i < 100 && !find(); i++) await wait(10);
    const content = gunzipSync(readFileSync(join(target, find()!))).toString();
    assert.match(content, /一条记录/);
    assert.match(content, /二条记录/);
  } finally {
    next.close();
  }
});

test("MCP 应用仅接受同一资源的指定类型，过滤秘密与主动内容", async () => {
  const uri = "ui://probe/view",
    meta = { ui: { resourceUri: uri } };
  const filter = (s: string) => s.replaceAll("sensitive", "***");
  for (const resourceUri of ["https://host/", "ui://host/../x"]) {
    assert.equal(
      await appView(
        { ui: { resourceUri } },
        async () => assert.fail("不应读取此地址"),
        filter,
      ),
      undefined,
    );
  }
  for (const item of [
    { uri, mimeType: "text/html" },
    { uri: uri + "2", mimeType: "text/html;profile=mcp-app" },
  ]) {
    assert.deepEqual(
      await appView(
        meta,
        async () => ({ contents: [{ ...item, text: "bad" }] }),
        filter,
      ),
      [],
    );
  }
  assert.deepEqual(viewSections("<p>sensitive</p>", filter), []);
  assert.deepEqual(
    viewSections(
      "<svg><script>alert(1)</script></svg><a href='xx'>link</a><p onclick='bad()'>safe</p>",
      filter,
    ),
    [{ tag: "p", children: ["safe"] }],
  );
});

test("09c 本机 MCP 一次确认绑定完整目录、参数、策略和版本，断线超时不重发", async (t) => {
  const { db, mcp } = sample(t);
  const sent: unknown[] = [];
  let variant = "",
    stall = "";
  const app = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const { id, method, params } = JSON.parse(text);
    if (!id) {
      res.writeHead(202).end();
      return;
    }
    if (method === "tools/call") sent.push(params.arguments);
    if (stall === method) return;
    const tool = {
      name: "probe",
      inputSchema: {
        type: "object",
        properties: { lookup: { type: "string" } },
      },
      annotations: { readOnlyHint: true },
      ...(variant === "output"
        ? { outputSchema: { type: "integer" } }
        : variant === "ui"
          ? { _meta: { ui: { resourceUri: "ui://probe/changed" } } }
          : variant === "write"
            ? { annotations: { readOnlyHint: true, destructiveHint: true } }
            : {}),
    };
    const result =
      method === "initialize"
        ? { protocolVersion: "2025-06-18", capabilities: { tools: {} } }
        : method === "tools/list"
          ? params.cursor
            ? { tools: [tool] }
            : {
                tools: [{ name: variant === "dup" ? "probe" : "prior" }],
                nextCursor: "next",
              }
          : { content: [{ type: "text", text: "done" }] };
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  t.after(() => {
    app.closeAllConnections();
    app.close();
  });
  const addr = app.address();
  assert.ok(addr && typeof addr !== "string");
  const config = {
    ...blank,
    name: "local",
    mode: "流式 HTTP" as const,
    url: "http://127.0.0.1:" + addr.port,
  };
  const { id, version } = (await mcp({ kind: "save", config })).servers[0];
  const connect = { kind: "connect", id, version } as const;
  const row = (await mcp(connect)).servers[0];
  assert.deepEqual(row.tools, ["prior", "probe"]);
  assert.deepEqual(row.definitions?.[1].inputs, ["lookup"]);
  const run = {
    kind: "run",
    id,
    version,
    tool: "probe",
    args: '{"data":{"x":1},"lookup":"ok"}',
  } as const;
  /** 从引擎预览中取本次票据，模拟用户稍后在原生对话框确认。 */
  async function approve() {
    const q = await mcp(run, "preview");
    assert.match(q.detail!, /最终参数/);
    assert.ok(q.ticket);
    return "approved-mcp:" + q.ticket;
  }
  await assert.rejects(mcp(run, "confirmed-mcp"), /确认/);
  const changed = await approve();
  await assert.rejects(
    mcp({ ...run, args: '{"data":{"x":2},"lookup":"ok"}' }, changed),
    /变化/,
  );
  await assert.rejects(mcp(run, changed), /确认/);
  const cancelled = await approve();
  await mcp(run, cancelled.replace("approved-", "cancel-"));
  await assert.rejects(mcp(run, cancelled), /确认/);
  const older = await approve(),
    latest = await approve();
  await assert.rejects(mcp(run, older), /确认/);
  db.setPrefs({ ...db.settings(), appliedPreferences: { mcpApps: true } });
  await assert.rejects(mcp(run, latest), /变化/);
  for (const mode of ["output", "ui", "write", "dup"]) {
    const ticket = await approve();
    variant = mode;
    await assert.rejects(
      mcp(run, ticket),
      mode === "dup" ? /重复/ : /定义或来源已变化/,
    );
    await assert.rejects(mcp(run, ticket), /确认/);
    variant = "";
  }
  assert.deepEqual(sent, []);
  const final = await approve();
  assert.equal(
    (await mcp({ ...run, args: '{"lookup":"ok","data":{"x":1}}' }, final))
      .output,
    "done",
  );
  await assert.rejects(mcp(run, final), /确认/);
  assert.deepEqual(sent, [JSON.parse(run.args)]);
  stall = "tools/list";
  await assert.rejects(mcp(run), /超时，未调用/);
  assert.equal(sent.length, 1);
  stall = "tools/call";
  await assert.rejects(mcp(run), /超时，执行结果未知/);
  assert.equal(sent.length, 2);
  stall = "";
  const before = await approve();
  variant = "write";
  const updated = (await mcp(connect)).servers[0];
  assert.notEqual(updated.version, version);
  assert.match(updated.changes!.join(""), /声称只读 → 可能写入/);
  await assert.rejects(mcp(run, before), /版本/);
  const stored = db.record<Record<string, unknown>>(
    "extensions:mcp-local",
    id,
  )!;
  delete stored.definitions;
  db.putRecord("extensions:mcp-local", id, stored);
  await assert.rejects(
    mcp({ ...run, version: updated.version }, "preview"),
    /重新连接/,
  );
  assert.equal(sent.length, 2);
});

test(
  "09c STDIO 不响应握手且忽略终止请求时释放读行等待与处理锁",
  { timeout: 22000 },
  async (t) => {
    const { root, mcp } = sample(t);
    const script = join(root, "slow.cjs");
    writeFileSync(
      script,
      'process.on("SIGTERM",()=>{});process.stdin.resume();setTimeout(()=>process.exit(),30000);',
    );
    const config = {
      ...blank,
      name: "slow",
      directory: root,
      command: process.execPath,
      fields: {
        ...blank.fields,
        参数: [{ id: randomUUID(), name: script, value: "" }],
      },
    };
    const { id, version } = (await mcp({ kind: "save", config })).servers[0];
    await assert.rejects(mcp({ kind: "connect", id, version }), /超时，未调用/);
    assert.equal(
      (await mcp({ kind: "remove", id, version })).servers.length,
      0,
    );
  },
);
