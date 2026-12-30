import {readJournal,savePrivate,witnessPath} from "../../apps/engine/src/development/project-journal";
import {fingerprint} from "../../apps/engine/src/agent/agent-access";
import {createRequire} from "node:module";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import childProcess, { type SpawnOptions } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import fs from "node:fs";
import { PassThrough } from "node:stream";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { running as activeProjects } from "../../apps/engine/src/development/project-development";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as tick } from "node:timers/promises";
import { ChatUpdates } from "../../apps/engine/src/chat/chat-updates";
import { ChatIdle, ChatQuestions } from "../../apps/engine/src/chat/chat-interaction";
import { Store } from "../../apps/engine/src/store";
import { Engine, type Host } from "../../apps/engine/src/engine";
import { capturePortable } from "../../apps/engine/src/data/portable-history";
import { RestoreDesk } from "../../apps/engine/src/data/restore";
import { validatePortable } from "../../apps/engine/src/data/portable-data";
import { describeAction } from "../../apps/desktop/src/main/app/recent";
import { codexIdentity } from "../../apps/engine/src/codex/codex";
import {
  followUp,
  modelCapabilities,modelRequestIssue,matchesConnection,
  listsAllChoices,
  publicChatReply,
  questionChoiceText,
  codexHost,
  modelHost,
  request,
  type ChatChoice,
  type ChatReadAccess,
  type CleanupPreview,
  type ChatTurn,
  type ChatRequest,
  type TemplateRequest,
  emptyTemplates,
  type ProviderInput,
  type Result,
} from "../../packages/protocol/src";

const base: ProviderInput = {
  name: "本机测试",
  protocol: "chat",
  host: "https://model.test/prefix/v1",
  enabled: true,
  models: ["model-A", "model-B"],
};
const input = { text: "生成示例", files: [] };
// 回环实测需要确认未继承前一条重启用例的 HTTP 替身。
const originalFetch = globalThis.fetch;
// 同一次测试重建引擎前先释放旧替身，避免叠套两次后框架只能恢复到第一层。
const restoreChatFetch = new WeakMap<TestContext, () => void>();
/** 为内存引擎模拟绑定凭据和供应商，只在测试进程中保留随机值。 */
function fixture(t: TestContext, file = ":memory:", chatChanged?: Host["chatChanged"], waitUnlock?: () => Promise<void>) {
  const vault = new Map<string, { key: string; target: string }>();
  const host: Host = {
    chatChanged,
    patchAddon: join(process.cwd(), "resources/patch.node"),
    refresh: () => assert.fail("不应刷新工作台"),
    notify: () => assert.fail("不应推送对话"),
    open: () => assert.fail("不应打开外部链接"),
    unlock: async () => assert.fail("不能使用内置连接器凭据"),
    seal: async () => assert.fail("不能使用内置连接器凭据"),
    chatVault: async (action, target, value) => {
      if (action === "seal") {
        const id = randomUUID();
        vault.set(id, { target, key: value });
        return id;
      }
      if (waitUnlock) await waitUnlock();
      const row = vault.get(value);
      if (row?.target !== target) throw Error();
      return row.key;
    },
  };
  const db = new Store(file);
  const engine = new Engine(db, host);
  t.after(() => engine.close());
  /** 通过共享协议入口调用，不绕过与真实引擎相同的运行时校验。 */
  async function call<T extends ChatRequest | TemplateRequest>(command: T, paths?: string[]): Promise<Result<T>> {
    return (await engine.handle(command, paths)) as Result<T>;
  }
  /** 每个模拟请求都必须显式关闭自动跳转。 */
  const seen: {
    url: string;
    headers: Headers;
    body: Record<string, unknown>;
  }[] = [];
  const queue: Response[] = [];
  restoreChatFetch.get(t)?.();
  const transport = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (init.redirect !== "manual") throw Error();
    seen.push({
      url,
      headers: new Headers(init.headers),
      body: JSON.parse(String(init.body || "{}")),
    });
    const next = queue.shift();
    if (!next) throw Error();
    return next;
  });
  restoreChatFetch.set(t, () => transport.mock.restore());
  /** 当前轮结束后再断言，避免依赖流式请求的精确计时。 */
  async function end(id: string) {
    for (let i = 0; i < 80; i++) {
      const turns = (await call({ op: "chatRead", id })).turns;
      const last = turns.at(-1)!;
      if (last.status !== "生成中") return last;
      await tick();
    }
    throw Error("生成未结束");
  }
  /** 创建供应商并组装当前窗口可见的显式目标。 */
  async function provider(
    config: Partial<ProviderInput> = {},
  ): Promise<ChatChoice> {
    const data = { ...base, ...config };
    const providerId = await call({ op: "chatSaveProvider", data });
    return {
      providerId,
      model: data.models[0],
      host: data.host,
      protocol: data.protocol,
      mode: "chat",
      effort: "auto",
    };
  }
  return { db, engine, call, seen, queue, end, provider, host };
}

/** 通过同一引擎核对来源、完整正文及桌面确认，测试端也不能手写旧消息绕过审核。 */
async function reviewedHandoff(
  engine:Engine,id:string,choice:ChatChoice,text:string,
  include:(r:import("../../packages/protocol/src").HandoffCandidate)=>boolean=()=>true,
  version?:string,
){
  const list=await engine.handle({op:"chatHandoffList",id,choice,version}) as import("../../packages/protocol/src").HandoffList;
  const options={text,ticket:list.ticket,picks:list.items.filter(include).map(r=>r.key)};
  const review=await engine.handle({op:"chatHandoffCheck",...options}) as import("../../packages/protocol/src").HandoffReview;
  const command={op:"chatHandoffSend" as const,...options,approval:review.approval};
  return {list,review,command,send:()=>engine.handle(command,"desktop")};
}

/** 模拟忽略流参数的兼容网关。 */
function answer(text = "模拟完成") {
  return Response.json({
    choices: [{ message: { content: text }, finish_reason: "stop" }],
  });
}

/** 逐字节切割中文、CRLF 和帧边界。 */
function stream(...frames: object[]) {
  const bytes = Buffer.from(
    frames
      .map((f) => "event: message\r\ndata: " + JSON.stringify(f) + "\r\n\r\n")
      .join(""),
  );
  return new Response(
    new ReadableStream({
      /** 让响应解析器处理任意字节位置的分包。 */
      start(controller) {
        for (const b of bytes) controller.enqueue(Uint8Array.of(b));
        controller.close();
      },
    }),
  );
}

const local = { protocol: "codex" as const, host: codexHost };
type MockExit = (code: number, close?: boolean) => void;

/** 仅模拟本机子进程的标准输入输出，覆盖协议分包和取消，测试绝不打开真实 Codex。 */
function mockCodex(t: TestContext) {
  const messages: { method: string; params: Record<string, unknown> }[] = [];
  const state = {
    projectHome: "",
    // 只记录合成测试代理的匹配结果，不保留启动环境或真实代理地址。
    proxyRoutes: [] as string[],
    cliVersion: "0.180.0-alpha.5.1",
    inputModalities:undefined as string[]|undefined,
    retired:false,
    userAgent: "",
    // 模拟初始化提交后连接中断，核对同一次确认不会重复执行脚本。
    disconnectSetup: false,
    projectConflict: false,
    truncateGuides: false,
    permissionRequest: false,
    requestDependency: false,
    nativeResults: [] as unknown[],
    // 反向提问独立于审批和动态工具，必须在原连接上单独回传。
    ask: undefined as undefined | Record<string, unknown>,
    isolatedQuestion: false,
    answers: [] as unknown[],
    extraSource: false,
    configDrift: false,
    changedProjectConfig: false,
    login: true,
    // 仅在绑定认证的用例中按临时目录返回独立身份。
    identities: new Map<string, string>(),
    workspaces: new Map<string, string>(),
    roots: [] as string[],
    // 只统计模拟进程，不启动用户的 Codex。
    starts: 0,
    ends: 0,
    disconnect: false,
    // 挂起目录首帧，验证停止发送不会结束共用的目录预热。
    delayCatalog: false,
    resumeCatalog: undefined as undefined | (() => void),
    interruptTurn: false,
    duplicateEnd: false,
    imageOnly: false,
    imageData: "",
    toolImages: [] as unknown[],
    reportedFailure: false,
    canDraw: true,
    canSearch: false,
    // 模拟跨进程保留的原生线程末轮，重启时可校验恢复边界。
    tips: new Map<string, string>(),
    // 模拟另一个客户端持有写入权，错误原文不得进入用户消息。
    busyWriter: false,
    rejectStart: false,
    keepMcp: false,
    noMcp: false,
    // 只给 first 模型声明速度能力，以便模拟切换模型和目录变动。
    serviceTiers: undefined as { id: string }[] | undefined,
    // 配置发现与授权确认使用不同 CLI 进程，可分别模拟服务顺序和成员变化。
    extraServers: [] as string[],
    reviewReply: false,
    reviewAccount: "test-A",
    quota: {} as Record<string,unknown>,
    isolated: true,
    hold: false,
    rejectSteer: false,
    holdSteer:false,
    // 用同一个模拟连接校验主输入引导和问题回复的原始传输内容。
    expectedSteer: "补充",
    finishTurn: undefined as undefined | (() => void),
    // 在正式回答前插入同一进程的模拟通知，允许显式覆盖线程或轮次来验证隔离。
    events: [] as { method: string; params: Record<string, unknown> }[],
    killed: 0,
    // 仅开发退出用例提供进程号并手动控制退出和管道关闭的先后。
    exitProbe: undefined as undefined | ((exit: MockExit) => void),
    malformed: false,
    toolResult: "",
    // 控制本轮请求的附件编号，记录回传，避免只验证输入里的文件名。
    readFiles: [] as number[],
    fileResults: [] as { success: boolean; contentItems: { text: string }[] }[],
    skillEnabled: true,
    strictRead: false,
    changedOutput:false,
    trustedRoot: "",
    deniedRoot: "",
    // 独立记录 CLI 收到的路径，可模拟会话参数被忽略的情况。
    sessionTrust: [] as string[],
    omitSessionTrust: false,
    // 模拟 CLI 合并用户与项目环境，同时保留配置来源供校验。
    userEnv: {} as Record<string, string>,
    projectEnv: {} as Record<string, string>,
    directCommand: false,
    wrongReviewer: false,
    // 模拟原生工具只在本次请求收到的 cwd 下执行。
    developStep: undefined as undefined | ((cwd: string) => void),
    skillPath: join(tmpdir(), "example", "SKILL.md"),
    mode: "plan",
    // 模拟本机 config.toml 的可选值，测试不读取真实用户配置。
    configuredEffort: undefined as string | undefined,
    configuredSpeed: undefined as string | undefined,
    // 混入新标识和重复项，确保不同模型的档位不依赖客户端已有的翻译表。
    efforts: ["high", "persistent", "max", "ultra", "future-1", "high"],
  };
  // 只伪装 Codex 程序存在，动态加载附件解析器时仍需按真实模块路径解析。
  const exists = fs.existsSync;
  t.mock.method(fs, "existsSync", (path: fs.PathLike) =>
    /[/\\]codex(\.exe)?$/i.test(String(path)) || exists(path));
  t.mock.method(
    childProcess,
    "spawn",
    (file: string, args: string[], options: SpawnOptions) => {
      assert.match(file, /codex(\.exe)?$/i);
      assert.deepEqual(args.slice(0, 3), [
        "app-server",
        "--listen",
        "stdio://",
      ]);
      assert.equal(options.shell, false);
      const root = options.env?.CODEX_HOME ?? "";
      // 按进程的实际 CLI 参数返回命名权限，故意保留用户层叠加与中途变动的反例。
      const profile = args.find((a) => a.startsWith("default_permissions="))?.split('"')[1];
      const dev = args.find(a => a.startsWith("permissions.orbit-dev-") && a.includes(".filesystem="))?.split(".")[1];
      /** 解出引擎实际传给命令行的 TOML 行内表，供配置回读校验。 */
      function configTable(prefix: string) {
        return JSON.parse(args.find(a => a.startsWith(prefix))!.slice(prefix.length).replaceAll('"=', '":'));
      }
      const direct = !profile && args.includes("features.shell_tool=true");
      const env = (dev || direct) && configTable("shell_environment_policy.set=");
      let checked = 0;
      /** 为只读新建、恢复、分叉还原本机已确认的执行环境。 */
      function scope(params: Record<string, unknown>) {
        if (direct)
          return {
            cwd: params.cwd,
            runtimeWorkspaceRoots: params.runtimeWorkspaceRoots,
            approvalsReviewer: state.wrongReviewer
              ? "user"
              : params.approvalsReviewer,
            thread: {
              id: threadId,
              ephemeral: false,
              environments: [
                {
                  environmentId: "local",
                  cwd: params.cwd,
                  runtimeWorkspaceRoots: params.runtimeWorkspaceRoots,
                },
              ],
            },
            sandbox:
              params.sandbox === "danger-full-access"
                ? { type: "dangerFullAccess" }
                : {
                    type: "workspaceWrite",
                    writableRoots: state.projectConflict ? ["/unexpected"] : [],
                    networkAccess: false,
                  },
            instructionSources: state.extraSource ? ["unexpected"] : [],
          };
        if (!profile) return {};
        const { cwd, runtimeWorkspaceRoots, approvalsReviewer } = params;
        return {
          cwd,
          runtimeWorkspaceRoots,
          approvalsReviewer,
          activePermissionProfile: { id: dev ?? profile },
          thread: {
            id: threadId,
            ephemeral: false,
            environments: [{ environmentId: "local", cwd, runtimeWorkspaceRoots }],
          },
          sandbox: dev ? { type: "workspaceWrite", networkAccess: false, writableRoots: [env.TMPDIR], excludeSlashTmp: true, excludeTmpdirEnvVar: true } : { type: "readOnly", networkAccess: false },
          instructionSources: state.extraSource ? ["unexpected"] : [],
        };
      }
      state.roots.push(root);
      state.proxyRoutes.push(
        options.env?.HTTPS_PROXY === "http://127.0.0.1:17890" &&
        options.env.http_proxy === options.env.HTTPS_PROXY && !options.env.NO_PROXY
          ? "代理"
          : options.env?.NO_PROXY === "*" && !options.env.HTTPS_PROXY ? "直连" : "原环境",
      );
      const stdin = new PassThrough(),
        stdout = new PassThrough();
      const probe = direct && state.exitProbe;
      const child = Object.assign(new EventEmitter(), {
        pid: probe ? 123 : undefined,
        exitCode: null as number | null,
        signalCode: null as string | null,
        stdin,
        stdout,
        /** 模拟停止本轮，立即关闭输出。 */
        kill() {
          state.killed++;
          stdout.end();
          if (probe) {
            child.signalCode = "SIGKILL";
            child.emit("exit", null, "SIGKILL");
            child.emit("close", null, "SIGKILL");
          }
        },
      });
      state.starts++;
      stdin.once("finish", () => {
        state.ends++;
        if (probe) {
          // 进程退出后，继承输出管道的子进程仍可能保持管道打开。
          probe((code, close = true) => {
            child.exitCode = code;
            child.emit("exit", code, null);
            if (close) {
              stdout.end();
              child.emit("close", code, null);
            }
          });
          return;
        }
        stdout.end();
        child.emit("close");
      });
      queueMicrotask(() => child.emit("spawn"));
      let threadId = randomUUID(),
        turnId = randomUUID(),
        itemId = randomUUID();
      /** 故意在中文字符中间分包，并混入另一个线程的输出。 */
      function write(value: unknown) {
        const bytes = Buffer.from(JSON.stringify(value) + "\n");
        const cut = bytes.indexOf("本") + 1;
        if (cut) stdout.write(bytes.subarray(0, cut));
        stdout.write(bytes.subarray(cut));
      }
      let dynamic = false;
      stdin.on("data", (buf) => {
        const { id, method, params } = JSON.parse(String(buf));
        if (!method && id === "question-rpc") {
          state.answers.push(JSON.parse(String(buf)).result);
          write({ method: "serverRequest/resolved", params: { threadId, requestId: id } });
        } else if (!method && id === "native") {
          state.nativeResults.push(JSON.parse(String(buf)).result);
          write({ method: "serverRequest/resolved", params: { threadId, requestId: id } });
        } else if (!method && String(id).startsWith("read-")) {
          state.fileResults.push(JSON.parse(String(buf)).result);
          if (id !== "read-" + state.readFiles.length) return;
        } else if (!method && id === "rpc") {
          state.toolResult = JSON.parse(
            String(buf),
          ).result.contentItems[0].text;
        } else messages.push({ method, params });
        if (method === "initialized") return;
        if (method === "initialize" && (state.projectHome || state.identities.has(root)))
          return write({
            id,
            result: {
              userAgent: state.userAgent || "test/" + state.cliVersion,
              codexHome: state.projectHome || root,
            },
          });
        if (method === "permissionProfile/list")
          return write({
            id,
            result: { data: [{ id: dev ?? profile, allowed: true }] },
          });
        if (method === "environment/status")
          return write({ id, result: { status: "ready" } });
        if (method === "command/exec") {
          if (state.disconnectSetup) return stdout.end();
          const command = params.command.at(-1);
          if (command === "pnpm install --offline")
            return write({ id, result: { exitCode: 1, stderr: "ERR_PNPM_STORE_DIR_OPEN_OPERATION_LOCK 私密输出" } });
          return write({ id, result: { exitCode: command === "exit 9" ? 9 : command === "sleep 120" ? 124 : 0 } });
        }
        const projects = {
          ...(state.trustedRoot && { [state.trustedRoot]: { trust_level: "trusted" } }),
          ...(state.deniedRoot && { [state.deniedRoot]: { trust_level: "untrusted" } }),
        };
        const session = args.some(a => a.startsWith("projects=")) && !state.omitSessionTrust
          ? configTable("projects=") : {};
        if (method === "config/read") state.sessionTrust = Object.keys(session);
        const shell = {
          inherit: "none",
          set: {
            ...(env || { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8" }),
            ...state.userEnv,
            ...state.projectEnv,
          },
        };
        const userShell = { shell_environment_policy: { set: state.userEnv } };
        const projectLayers = Object.keys(state.projectEnv).length ? [{
          name: { type: "project" },
          version: "project",
          config: { shell_environment_policy: { set: state.projectEnv } },
        }] : [];
        if (method === "config/read" && direct) {
          const features = Object.fromEntries(
            args
              .filter((a) => /^features\..+=(false|true)$/.test(a))
              .map((a) => [a.split(".")[1].split("=")[0], a.endsWith("=true")]),
          );
          return write({
            id,
            result: {
              config: {
                projects:{...projects,...session},
                features,
                project_doc_max_bytes: 32768,
                allow_login_shell: false,
                web_search: "disabled",
                shell_environment_policy: shell,
              },
              layers: [
                {name:{type:"sessionFlags"},version:"session",config:{projects:session}},
                {
                  name: { type: "user" },
                  version: state.changedProjectConfig
                    ? "changed"
                    : state.configDrift
                      ? String(++checked)
                      : "ok",
                  config: { projects, ...userShell },
                },
                ...projectLayers,
              ],
            },
          });
        }
        if (method === "config/read" && profile) {
          const field = "permissions." + profile + ".filesystem=";
          const filesystem = JSON.parse(
            args
              .find((a) => a.startsWith(field))!
              .slice(field.length)
              .replaceAll('"=', '":'),
          );
          const permissions = {
            [profile]: { filesystem, network: { enabled: false } },
          };
          if (dev) permissions[dev] = {
            filesystem: configTable("permissions." + dev + ".filesystem="),
            network: { enabled: false },
          };
          const features = Object.fromEntries(
            args
              .filter((a) => /^features\..+=(false|true)$/.test(a))
              .map((a) => [a.split(".")[1].split("=")[0], a.endsWith("=true")]),
          );
          checked++;
          return write({
            id,
            result: {
              config: {
                default_permissions: profile,
                projects: { ...projects, ...session },
                project_doc_max_bytes: state.truncateGuides ? 1 : 32768,
                permissions,
                features,
                allow_login_shell: false,
                web_search: "disabled",
                project_root_markers: [".orbit-boundary"],
                shell_environment_policy: shell,
              },
              layers: [
                {
                  name: { type: "sessionFlags" },
                  version: "ok",
                  config: { permissions, projects: session },
                },
                {
                  name: { type: "user" },
                  version: state.configDrift ? String(checked) : "ok",
                  config: { projects, ...userShell, ...(state.projectConflict && { permissions }) },
                },
                ...projectLayers,
              ],
            },
          });
        }
        if (method === "account/rateLimits/read")return write({id,result:state.quota});
        if (method === "account/read" && state.disconnect) {
          state.disconnect = false;
          return stdout.end();
        }
        if (method === "thread/unsubscribe")
          return write({ id, result: { status: "unsubscribed" } });
        if (method === "account/read")
          return write({
            id,
            result: {
              ...(state.identities.has(root) && {userId:state.identities.get(root),workspaceRouting:{chatgptAccountId:state.workspaces.get(root)??"demo"}}),
              account: state.login
                ? { type: "chatgpt", email: state.reviewAccount }
                : null,
            },
          });
        if (method === "plugin/installed")
          return write({
            id,
            result: {
              marketplaces: [
                {
                  name: "Local",
                  plugins: [
                    {
                      id: "plugin-1",
                      name: "Plugin",
                      installed: true,
                      enabled: true,
                    },
                  ],
                },
              ],
              marketplaceLoadErrors: [],
            },
          });
        if (method === "app/installed")
          return write({
            id,
            result: {
              apps: [
                {
                  id: "one",
                  runtimeName: "App",
                  enabled: true,
                  callable: true,
                },
              ],
            },
          });
        if (method === "configRequirements/read")return write({id,result:{requirements:{allowedWebSearchModes:["cached","disabled"]}}});
        if (method === "hooks/list") {
          // 本机 CLI 在强制关闭 hooks 时返回空列表。专用检查连接不能沿用聊天启动参数。
          const hooks = args.includes("features.hooks=false") ? [] : [{
            source:"user", handlerType:"prompt", sourcePath:"/demo/config.toml", currentHash:"abc",
            eventName:"stop", enabled:true, isManaged:false,
          }];
          return write({id,result:{data:[{hooks}]}});
        }
        if (method === "config/read")
          return write({
            id,
            result: {
              config: {
                project_doc_max_bytes:32768,
                model_reasoning_effort: state.configuredEffort,
                service_tier: state.configuredSpeed,
                mcp_servers: {
                  ...Object.fromEntries(state.extraServers.map((name) => [
                    name,
                    { enabled: !args.includes(`mcp_servers.${name}.enabled=false`) },
                  ])),
                  demo: {
                    enabled: !state.noMcp && (state.keepMcp || !args.includes("mcp_servers.demo.enabled=false")),
                    command: "private-command",
                    env: { KEY: "private-env" },
                  },
                },
              },
            },
          });
        if (method === "collaborationMode/list")
          return write({
            id,
            result: { data: [{ name: "Some Mode", mode: state.mode }] },
          });
        if (method === "skills/list") {
          const skill = {
            name: "example-42",
            description: "示例",
            scope: "user",
            pluginId: "plugin-1",
            path: state.skillPath,
            enabled: state.skillEnabled,
          };
          return write({
            id,
            result: {
              data: [
                {
                  skills: [
                    skill,
                    { ...skill, name: "off", enabled: false },
                    {
                      ...skill,
                      name: "external",
                      dependencies: { tools: [{}] },
                    },
                  ],
                  errors: [],
                },
              ],
            },
          });
        }
        if (method === "model/list" && state.delayCatalog) {
          state.resumeCatalog = () => write({ id, result: { data: [
            { model: "first", hidden: false, isDefault: true, supportedReasoningEfforts: [] },
          ] } });
          return;
        }
        if (method === "model/list")
          return write({
            id,
            result: params.cursor
              ? {
                  data: [
                    {
                      model: "first",
                      isDefault: true,
                      inputModalities:state.inputModalities,
                      hidden:state.retired,
                      serviceTiers: state.serviceTiers,
                      defaultReasoningEffort: "high",
                      supportedReasoningEfforts: state.efforts.map(
                        (reasoningEffort) => ({
                          reasoningEffort,
                          description: "仅用于模拟目录",
                        }),
                      ),
                    },
                  ],
                  nextCursor: null,
                }
              : {
                  data: [
                    {
                      model: "second",
                      isDefault: false,
                      hidden: false,
                      defaultReasoningEffort: "low",
                      supportedReasoningEfforts: [{ reasoningEffort: "low" }],
                    },
                    // 自动档也复核目录，常用测试连接的两个模型须真实出现在模拟目录中。
                    { model: "model-A", isDefault: false, hidden: false },
                    { model: "model-B", isDefault: false, hidden: false },
                    { model: "gpt-6.3-astra", isDefault:false, hidden:false },
                    { model: "hide", isDefault: false, hidden: true },
                  ],
                  nextCursor: "next",
                },
          });
        if (method === "mcpServerStatus/list") {
          const app = params.serverName === "codex_apps";
          const read = {
            name: "read",
            ...(state.changedOutput&&{outputSchema:{type:"object",properties:{result:{type:"boolean"}}}}),
            inputSchema: state.strictRead
              ? {
                  type: "object",
                  properties: { word: { type: "string" } },
                  required: ["word"],
                  additionalProperties: false,
                }
              : { type: "object" },
            annotations: { readOnlyHint: true, openWorldHint: false },
            _meta: app ? { connector_id: "one" } : {},
          };
          return write({
            id,
            result: {
              data: [
                {
                  name: params.serverName,
                  tools: {
                    read,
                    write: { ...read, name: "write", annotations: null },
                    foreign: {
                      ...read,
                      name: "foreign",
                      _meta: { connector_id: "two" },
                    },
                  },
                },
              ],
            },
          });
        }
        if (method === "mcpServer/tool/call")
          return write({
            id,
            result: {
              isError: state.reportedFailure,
              content: [
                {
                  type: "text",
                  text: "OK " + params.server + " " + params.tool,
                },
                ...state.toolImages,
              ],
            },
          });
        if (method === "thread/resume" || method === "thread/fork") {
          if (state.busyWriter)
            return write({ id, error: { code: -1, message: "thread-store conflict: private already has an active writer" } });
          if (!state.tips.has(params.threadId)) return write({ id, error: {code: -1} });
          threadId = method === "thread/fork" ? randomUUID() : params.threadId;
          if (method === "thread/fork") state.tips.set(threadId, params.lastTurnId);
          return write({id, result: {
            thread: {id:threadId, ephemeral:false, environments:[{environmentId:"local"}]},
            model:params.model, modelProvider:params.modelProvider, approvalPolicy:params.approvalPolicy,
            sandbox:{type:"readOnly"}, instructionSources:[],
            ...scope(params),
          }});
        }
        if (method === "thread/turns/list")
          return write({id,result:{data:state.tips.get(threadId) ? [{id:state.tips.get(threadId),status:"completed"}] : []}});
        if (method === "turn/start") {
          assert.equal(params.threadId,threadId);
          if (dev || direct) state.developStep?.(params.cwd);
          if (state.rejectStart) return write({ id, error: { code: -1 } });
          turnId = randomUUID();
          state.tips.set(threadId,turnId);
        }
        if (method === "thread/start") {
          threadId = randomUUID();
          state.tips.set(threadId, "");
          turnId = randomUUID();
          itemId = randomUUID();
          dynamic = params.dynamicTools?.[0]?.name === "orbit_tool";
        }
        if (method === "turn/start" && state.interruptTurn) return stdout.end();
        if (method === "thread/start")
          return write({
            id,
            result: {
              isolatedDynamicTools: params.isolatedDynamicTools ? state.isolated : undefined,
              model: params.model,
              modelProvider: params.modelProvider,
              approvalPolicy: params.approvalPolicy,
              sandbox: { type: "readOnly" },
              instructionSources: [],
              thread: {
                id: threadId,
                ephemeral: params.ephemeral,
                environments: params.environments,
              },
              ...scope(params),
            },
          });
        if (method === "modelProvider/capabilities/read")
          return write({ id, result: { imageGeneration: state.canDraw, webSearch: state.canSearch } });
        if (method === "thread/images/read")
          return write({ id, result: { result: state.imageData } });
        if (method === "turn/steer") {
          assert.equal(params.expectedTurnId, turnId);
          assert.equal(params.threadId, threadId);
          assert.equal(params.input[0].text, state.expectedSteer);
          if(state.holdSteer)return;
          if (state.rejectSteer) return write({ id, result: { turnId: "other" } });
          write({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId, delta: "接收" } });
          write({ id, result: { turnId } });
          write({ method: "item/completed", params: { threadId, turnId,
            item: { type: "agentMessage", id: itemId, text: "接收完成" } } });
          return write({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
        }
        if (method && method !== "turn/start") return write({ id, result: {} });
        if (method) write({ id, result: { turn: { id: turnId } } });
        if (method && state.ask) {
          if (state.isolatedQuestion)
            return write({id:"question-rpc",method:"item/tool/call",params:{threadId,turnId,callId:itemId,namespace:null,tool:"orbit_ask_user",arguments:state.ask}});
          write({ id: "question-rpc", method: "item/tool/requestUserInput",
            params: { threadId, turnId, itemId, ...state.ask } });
          if (state.ask.isBlocking !== false) return;
          write({ method: "item/completed", params: { threadId, turnId,
            item: { id: "working", type: "agentMessage", phase: "commentary", text: "仍可并行处理" } } });
          return;
        }
        if (direct && method && state.directCommand)
          return write({
            id: "native",
            method: "item/commandExecution/requestApproval",
            params: {
              threadId,
              turnId,
              itemId,
              startedAtMs: Date.now(),
              cwd: params.cwd,
              command: "echo synthetic-command",
              availableDecisions: ["accept", "cancel"],
            },
          });
        if (dev && method && state.requestDependency)
          return write({
            id: "native",
            method: "item/permissions/requestApproval",
            params: {
              threadId, turnId, itemId, startedAtMs: Date.now(), cwd: params.cwd,
              permissions: { fileSystem: { read: [join(env.TMPDIR, "..", "..", "deps", "sample", "package.json")] } },
            },
          });
        if (method && state.permissionRequest)
          return write({
            id: "approval",
            method: "item/permissions/requestApproval",
            params: { threadId, turnId },
          });
        if (method && state.readFiles.length) {
          state.readFiles.forEach((index, i) =>
            write({
              id: "read-" + (i + 1),
              method: "item/tool/call",
              params: { threadId, turnId, callId: "call-" + i, tool: "orbit_read_attachment", arguments: { index } },
            }),
          );
          return;
        }
        if (dynamic && method)
          return write({
            id: "rpc",
            method: "item/tool/call",
            params: {
              threadId,
              turnId,
              callId: "c",
              tool: "orbit_tool",
              arguments: { word: "demo" },
            },
          });
        for (const event of state.events) {
          const target =
            event.method === "thread/prediction/updated"
              ? { sourceTurnId: turnId }
              : { turnId };
          write({
            method: event.method,
            params: { threadId, ...target, ...event.params },
          });
        }
        if (state.hold) {
          state.finishTurn = () => write({
            method: "turn/completed", params: {threadId, turn: {id: turnId, status: "completed"}},
          });
          return;
        }
        if (state.imageOnly) return write({
          method: "turn/completed", params: {threadId, turn: {id: turnId, status: "completed"}},
        });
        if (state.malformed)
          return stdout.end('{"private":"不应回显" broken\n');
        let reply = "本机回复";
        if (state.reviewReply) {
          const input = params.input[0].text;
          const { round, allowed } = JSON.parse(input.split("\n")[0].slice(5));
          const action = allowed.includes("version")
            ? "version"
            : allowed.includes("diff")
              ? "diff"
              : input.includes("差异折叠") && allowed.includes("discussion")
                ? "discussion"
                : "report";
          reply = JSON.stringify(
            action === "report"
              ? {
                  round,
                  action,
                  summary: "静态评审",
                  issues: input.includes("+onFilter = () => { load(page)")
                    ? [
                        {
                          refs: ["D1"],
                          reason: "没有重置分页",
                          impact: "沿用旧页",
                          fix: "重置到第一页",
                          kind: "推断",
                        },
                      ]
                    : [],
                  gaps: [],
                }
              : { round, action },
          );
        }
        const delta = { threadId, turnId, itemId, delta: reply.slice(0, 2) };
        write({
          method: "item/agentMessage/delta",
          params: { ...delta, threadId: "other" },
        });
        write({ method: "item/reasoning/textDelta", params: delta });
        write({ method: "item/agentMessage/delta", params: delta });
        write({
          method: "item/completed",
          params: {
            threadId,
            turnId,
            item: { type: "agentMessage", id: itemId, text: reply },
          },
        });
        if (state.duplicateEnd)
          write({
            method: "turn/completed",
            params: { threadId, turn: { id: turnId, status: "completed" } },
          });
        write({
          method: "turn/completed",
          params: { threadId, turn: { id: turnId, status: "completed" } },
        });
      });
      return child;
    },
  );
  return { state, messages };
}

/** 为两个账号准备独立的模拟认证目录，所有请求都经过真实供应商配置校验。 */
async function accountBindingFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "orbit-auth-choice-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "hub.sqlite");
  const { call, db, engine, end, queue, provider, seen } = fixture(t, file);
  const { state, messages } = mockCodex(t);
  const [a, b] = ["个人", "工作"].map((name) => {
    const id = randomUUID(),
      homeKey = randomUUID();
    const root = join(db.codexRoot(), homeKey);
    fs.mkdirSync(root, { recursive: true });
    state.identities.set(root, id);
    db.putCodexAccount({
      id,
      name,
      homeKey,
      source: "managed",
      status: "已登录",
      plan: "plus",
      displayEmail: "***",
      checkedAt: 1,
      createdAt: 1,
      identityKey: codexIdentity({
        userId: id,
        workspaceRouting: { chatgptAccountId: "demo" },
      }),
    });
    return { id, root };
  });
  const data = { ...base, ...local, codexAuthId: a.id, models: ["first", "model-B"] };
  const providerId = await call({ op: "chatSaveProvider", data });
  const choice: ChatChoice = {
    ...local,
    providerId,
    codexAuthId: a.id,
    model: "first",
    mode: "chat",
    effort: "auto",
  };
  return {
    call,
    db,
    engine,
    end,
    state,
    messages,
    a,
    b,
    file, queue, provider, seen,
    data,
    providerId,
    choice,
  };
}

test("Codex 认证绑定 · 未绑定原生线程时按供应商选择目录，确认改绑后可继续，错号不发送", async (t) => {
  const {
    call,
    db,
    engine,
    end,
    state,
    messages,
    a,
    b,
    data,
    providerId,
    choice,
  } = await accountBindingFixture(t);
  // 没有原生能力的旧会话只保存本地问答，可在明确确认后交给新接收方。
  state.canDraw = false;
  state.canSearch = false;
  assert.equal((await call({ op: "chatProviders" }))[0].codexAuthName, "个人");
  await assert.rejects(
    engine.handle({
      op: "codexAccounts",
      action: { kind: "remove", id: a.id },
    }),
    /供应商/,
  );
  await assert.rejects(
    call({ op: "chatModels", data: { ...local, id: providerId } }),
    /认证/,
  );
  assert(
    !request.safeParse({
      op: "chatSaveProvider",
      data: { ...base, codexAuthId: a.id },
    }).success,
  );
  await call({ op: "chatModels", data: { ...local, codexAuthId: a.id } });
  await call({ op: "chatCodexEfforts", id: providerId });
  await call({
    op: "chatTest",
    data: { ...local, codexAuthId: a.id },
    model: "first",
  });
  const id = await call({ op: "chatSend", choice, input });
  assert.equal((await end(id)).status, "已完成");
  assert.equal(db.latestNativeBinding(id), undefined);
  assert.deepEqual(new Set(state.roots), new Set([a.root]));
  state.roots.length = 0;
  await call({
    op: "chatSaveProvider",
    data: { ...data, id: providerId, codexAuthId: b.id },
  });
  await assert.rejects(
    call({ op: "chatSend", id, choice, input }),
    /模型配置已变化/,
  );
  const next = { ...choice, codexAuthId: b.id };
  await assert.rejects(
    call({ op: "chatSend", id, choice: next, input }),
    /请确认/,
  );
  assert.equal(
    messages.some((m) => m.method === "thread/inject_items"),
    false,
  );
  await assert.rejects(call({op:"chatSend",id,choice:next,input,confirmHistory:true}),/交接/);
  const swap=await reviewedHandoff(engine,id,next,input.text);
  await swap.send();
  assert.equal((await end(id)).status, "已完成");
  assert.deepEqual(new Set(state.roots),new Set([a.root,b.root]),"预览和接纳分别只读核验原账号和新账号");
  assert.equal(messages.filter(m=>m.method==="thread/inject_items").length,0);
  assert.match(swap.review.body,/生成示例[\s\S]*本机回复/);
  assert.equal((messages.filter(m=>m.method==="turn/start").at(-1)!.params.input as {text:string}[])[0].text,swap.review.body);
  state.identities.set(b.root, a.id);
  const count = messages.filter((m) => m.method === "turn/start").length;
  await call({ op: "chatSend", id, choice: next, input });
  assert.match((await end(id)).error ?? "", /认证已变化/);
  assert.equal(messages.filter((m) => m.method === "turn/start").length, count);
});

test("Codex 认证绑定 · 原生线程拒绝跨账号重放，切回原认证可原地重试", async (t) => {
  const { call, db, end, state, messages, b, data, providerId, choice } =
    await accountBindingFixture(t);
  const id = await call({ op: "chatSend", choice, input });
  const first = await end(id);
  assert.equal(first.status, "已完成");
  const binding = db.nativeBinding(id, first.id);
  assert.ok(binding?.threadId);
  state.roots.length = 0;
  await call({
    op: "chatSaveProvider",
    data: { ...data, id: providerId, codexAuthId: b.id },
  });
  const next = { ...choice, codexAuthId: b.id };
  await assert.rejects(
    call({ op: "chatSend", id, choice: next, input }),
    /请确认/,
  );
  // 确认历史接收方并不改变已绑定的原生线程。改绑不能向新账号发送原有问答。
  const before = messages.length;
  await assert.rejects(call({ op: "chatSend", id, choice: next, input, confirmHistory: true }),/交接/);
  assert.deepEqual(db.latestNativeBinding(id)?.binding, binding);
  assert.equal(db.chatTurns(id).length,1,"旧布尔确认在建轮次前拒绝");
  assert.deepEqual(
    messages
      .slice(before)
      .filter((m) => /^(thread|turn)\//.test(m.method))
      .map((m) => m.method),
    [],
  );

  // 新账号可在另一条独立对话中正常生成。
  const other = await call({ op: "chatSend", choice: next, input });
  const second = await end(other);
  assert.equal(second.status, "已完成", second.error);
  const otherBinding = db.nativeBinding(other, second.id);
  assert.ok(otherBinding?.threadId);
  assert.notEqual(otherBinding.threadId, binding.threadId);
  assert.deepEqual(new Set(state.roots), new Set([b.root]));

  // 改回原账号后可重试，仍然续接第一次生成的线程。
  await call({ op: "chatSaveProvider", data: { ...data, id: providerId } });
  state.rejectStart=true;
  await call({op:"chatSend",id,choice,input});
  const blocked=await end(id);
  assert.equal(blocked.status,"失败");
  state.rejectStart=false;
  await call({
    op: "chatSend",
    id,
    choice,
    input,
    retry: blocked.id,
    confirmHistory: true,
  });
  const resumed = await end(id);
  assert.equal(resumed.status, "已完成", resumed.error);
  assert.equal(db.nativeBinding(id, resumed.id).threadId, binding.threadId);
});

test("模型代理 · Codex 目录默认使用代理，单模型可直连，隔离目录和进程环境不变", async (t) => {
  const { call, end, state, a, data, choice, providerId } = await accountBindingFixture(t);
  const before = process.env.HTTPS_PROXY;
  assert.equal(await call({ op: "chatProxy" }), "");
  for (const address of ["http://user:pass@demo:80", "https://demo:80", "http://host:7890/a", "host:65536", "host:0", "host:80?q=1"])
    assert(!request.safeParse({ op: "chatProxy", address }).success);
  assert.equal(await call({ op: "chatProxy", address: "127.0.0.1:17890" }), "http://127.0.0.1:17890");
  await call({ op: "chatSaveProvider", data: { ...data, id: providerId, modelOptions: [{ id: "model-B", useProxy: false }] } });
  await call({ op: "chatCodexEfforts", id: providerId });
  assert.equal(state.proxyRoutes.at(-1), "代理");
  for (const [model, route] of [["first", "代理"], ["model-B", "直连"]]) {
    const id = await call({ op: "chatSend", choice: { ...choice, model }, input });
    const turn = await end(id);
    assert.equal(turn.status, "已完成", turn.error);
    assert.equal(state.proxyRoutes.at(-1), route);
  }
  assert.deepEqual(new Set(state.roots), new Set([a.root]));
  assert.equal(process.env.HTTPS_PROXY, before);
});

test("模型代理 · 实际 HTTP 请求按供应商和单模型分流，重启保留，代理故障不直连重发", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "orbit-proxy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "hub.sqlite");
  const first = fixture(t, file);
  // 真实请求只使用两个临时回环端口，代理替身直接回答，不转发。
  const hits: string[] = [];
  /** 两端均返回固定的目录和对话，按实际到达的服务区分网络路径。 */
  async function listen(name: string) {
    const server = createServer((req, res) => {
      req.resume();
      const path = new URL(req.url!, "http://localhost").pathname;
      hits.push(name + path);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(req.method === "GET"
        ? { data: [{ id: "model-A" }] }
        : { choices: [{ message: { content: name }, finish_reason: "stop" }] }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.closeAllConnections(); server.close(); });
    const address = server.address();
    assert(address && typeof address !== "string");
    return { server, url: "http://127.0.0.1:" + address.port };
  }
  const proxy = await listen("代理");
  const target = await listen("直连");
  // 验证 HTTPS 只把目的地址交给代理，拒绝隧道后不重放到目标。
  const tunnels: string[] = [];
  proxy.server.on("connect", (req, socket) => {
    tunnels.push(req.url!);
    socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
  });
  await first.call({ op: "chatProxy", address: proxy.url });
  const choice = await first.provider({ host: target.url, modelOptions: [{ id: "model-B", useProxy: false }] });
  first.engine.close();
  t.mock.restoreAll();
  const { call, end } = fixture(t, file);
  t.mock.restoreAll();
  assert.equal(await call({ op: "chatProxy" }), proxy.url);
  const data = { host: target.url, protocol: "chat" as const };
  await call({ op: "chatModels", data });
  await call({ op: "chatModels", data: { ...data, useProxy: false } });
  await assert.rejects(call({ op: "chatModels", data: { ...data, host: target.url.replace("http:", "https:") } }), /代理/);
  assert.deepEqual(tunnels, [new URL(target.url).host]);
  assert.deepEqual(hits, ["代理/models", "直连/models"]);
  const send = { op: "chatSend" as const, choice, input };
  for (const [model, route] of [["model-A", "代理"], ["model-B", "直连"]]) {
    const turn = await end(await call({ ...send, choice: { ...choice, model } }));
    assert.equal(turn.status, "已完成", turn.error);
    assert.equal(turn.reply, route);
  }
  proxy.server.closeAllConnections();
  await new Promise<void>(resolve => proxy.server.close(() => resolve()));
  const count = hits.length;
  await assert.rejects(call({ op: "chatModels", data }), /代理/);
  assert.equal(hits.length, count);
  assert.equal(await call({ op: "chatProxy", address: "" }), "");
  await call({ op: "chatModels", data });
  assert.equal(hits.at(-1), "直连/models");
});

test("对话隔离 · 旧本机绑定只使用临时线程，转独立后从 Orbit 问答重建，下一轮恢复独立线程", async (t) => {
  const { call, db, state, choice, a, messages, end } =
    await accountBindingFixture(t);
  const managed = db.codexAccounts().find((row) => row.id === a.id)!;
  const localHome = process.env.CODEX_HOME ?? "";
  state.identities.set(localHome, a.id);
  db.putCodexAccount({ ...managed, source: "local", homeKey: undefined });
  const send = { op: "chatSend" as const, choice, input };
  const id = await call(send);
  const first = await end(id);
  assert.equal(first.status, "已完成", first.error);
  assert.equal(db.nativeBinding(id, first.id).temporary, true);
  assert.deepEqual(db.missingChatStats(id), []);
  const legacy = {
    ...db.nativeBinding(id, first.id),
    temporary: undefined,
    threadId: randomUUID(),
    turnId: randomUUID(),
  };
  db.putNativeBinding(id, first.id, legacy);
  state.tips.set(legacy.threadId, randomUUID());
  const fork = await call({
    op: "chatFork",
    id,
    turnId: first.id,
    before: false,
  });
  await call({ ...send, id: fork });
  assert.equal((await end(fork)).status, "已完成");
  assert.equal(messages.filter((m) => m.method === "thread/start").length, 2);
  assert(
    messages
      .filter((m) => m.method === "thread/start")
      .every((m) => m.params.ephemeral),
  );
  assert(
    !messages.some(
      (m) => m.method === "thread/fork" || m.method === "thread/resume",
    ),
  );
  db.putCodexAccount({ ...managed, changedHome: true });
  state.roots.length = 0;
  await call({ ...send, id });
  const next = await end(id);
  assert.equal(next.status, "已完成", next.error);
  const binding = db.nativeBinding(id, next.id);
  assert.equal(binding.homeKey, managed.homeKey);
  assert.equal(
    db.missingChatStats(id).find((t) => t.id === next.id)?.homeKey,
    managed.homeKey,
  );
  assert.notEqual(binding.threadId, legacy.threadId);
  assert.equal(
    messages.findLast((m) => m.method === "thread/start")?.params.ephemeral,
    false,
  );
  assert.match(
    JSON.stringify(
      messages.findLast((m) => m.method === "thread/inject_items"),
    ),
    /本机回复/,
  );
  await call({ ...send, id });
  assert.equal((await end(id)).status, "已完成");
  assert.deepEqual(new Set(state.roots), new Set([a.root]));
  assert.deepEqual(
    messages
      .filter((m) => m.method === "thread/resume")
      .map((m) => m.params.threadId),
    [binding.threadId],
  );
  assert(!JSON.stringify(messages).includes(legacy.threadId));
  assert.equal(db.chatTurns(id).length, 3);
});

test("对话隔离 · CLI 回报其他账号目录时不创建线程也不发送历史", async (t) => {
  const { state, messages, call, end, choice, b } =
    await accountBindingFixture(t);
  state.projectHome = b.root;
  const id = await call({ op: "chatSend", choice, input });
  const last = await end(id);
  assert.equal(last.status, "失败");
  assert.match(last.error!, /独立登录目录/);
  assert(!messages.some((m) => /^(thread|turn)\//.test(m.method)));
});

test("对话隔离 · 旧未绑定账号不能启动项目线程，本机换号不重放普通聊天", async (t) => {
  const f = projectFixture(t, true);
  const { state, messages } = mockCodex(t);
  const choice = await f.provider(local);
  const { projectId, selected } = await f.create();
  await assert.rejects(
    f.engine.handle(
      { op: "chatAccessSet", choice, projectId, folderId: selected[0] },
      "preview",
    ),
    /独立登录/,
  );
  assert(!messages.some((m) => m.method === "thread/start"));
  const send = { op: "chatSend" as const, choice, input };
  const id = await f.call(send);
  assert.equal((await f.end(id)).status, "已完成");
  state.reviewAccount = "other";
  await f.call({ ...send, id });
  assert.match((await f.end(id)).error!, /账号/);
  assert(!messages.some((m) => m.method === "thread/inject_items"));
  assert.equal(messages.filter((m) => m.method === "turn/start").length, 1);
});

test("对话本地 Codex 拒绝混用网关地址、路径、协议和密钥，保持原默认项", async (t) => {
  const { call, provider, seen } = fixture(t);
  for (const override of [
    { host: base.host },
    { protocol: "chat" },
    { token: randomUUID() },
    { catalogPath: "/models" },
    { pricingUrl: base.host },
    { modelOptions: [{ id: "model-A", protocol: "responses" }] },
    { modelOptions: [{ id: "model-A", auth: "none" }] },
    { command: "other" },
  ])
    assert.equal(
      request.safeParse({
        op: "chatSaveProvider",
        data: { ...base, ...local, ...override },
      }).success,
      false,
    );
  assert.equal(
    request.safeParse({
      op: "chatTest",
      data: local,
      model: "first",
      modelProtocol: "chat",
    }).success,
    false,
  );
  const gateway = await provider({ token: randomUUID() });
  const choice = await provider({ ...local, name: "Codex" });
  const configs = await call({ op: "chatProviders" });
  assert.equal(configs[0].preferred, gateway.model);
  assert.equal(configs[1].hasKey, false);
  assert.equal(configs[1].preferred, undefined);
  await assert.rejects(
    call({
      op: "chatSaveProvider",
      data: { ...base, ...local, id: gateway.providerId },
    }),
    /新建供应商/,
  );
  await assert.rejects(
    call({
      op: "chatSaveProvider",
      data: { ...base, id: choice.providerId, token: randomUUID() },
    }),
    /新建供应商/,
  );
  assert.equal(seen.length, 0);
});

test("对话本地 Codex 按模型获取档位和默认值，过滤隐藏项，读取不创建线程", async (t) => {
  const { call, provider, seen } = fixture(t);
  const { messages, state } = mockCodex(t);
  const gateway = await provider();
  await assert.rejects(
    call({ op: "chatCodexEfforts", id: gateway.providerId }),
    /本地 Codex/,
  );
  assert.equal(messages.length, 0);
  const choice = await provider({
    ...local,
    name: "Codex",
    models: ["first", "second", "hide"],
  });
  const command = { op: "chatCodexEfforts" as const, id: choice.providerId };
  assert.deepEqual(await call(command), [
    { model: "second", efforts: ["low"], defaultEffort: "low" },
    {
      model: "first",
      efforts: ["high", "persistent", "max", "ultra", "future-1"],
      defaultEffort: "high",
    },
  ]);
  state.configuredEffort = "persistent";
  /** 按目录顺序检查每个模型实际可用的默认档位。 */
  const defaults = async () =>
    (await call(command)).map((m) => m.defaultEffort);
  assert.deepEqual(await defaults(), ["low", "persistent"]);
  const data = {
    ...base,
    ...local,
    id: choice.providerId,
    name: "Codex",
    models: ["first", "second"],
  };
  await call({ op: "chatSaveProvider", data: { ...data, codexEffort: "max" } });
  assert.deepEqual(await defaults(), ["low", "max"]);
  await call({ op: "chatSaveProvider", data: { ...data, codexEffort: "low" } });
  assert.deepEqual(await defaults(), ["low", "persistent"]);
  await call({ op: "chatSaveProvider", data });
  state.configuredEffort = "future-1";
  assert.deepEqual(await defaults(), ["low", "future-1"]);
  state.configuredEffort = "unsupported";
  assert.deepEqual(await defaults(), ["low", "high"]);
  assert.equal(
    request.safeParse({
      op: "chatSaveProvider",
      data: { ...base, codexEffort: "high" },
    }).success,
    false,
  );
  await call({
    op: "chatSaveProvider",
    data: {
      ...data,
      modelOptions: [{ id: "second", disabled: true }],
    },
  });
  state.efforts = [];
  assert.deepEqual(await call(command), [
    { model: "first", efforts: [], defaultEffort: undefined },
  ]);
  state.login = false;
  await assert.rejects(call(command), /ChatGPT 登录/);
  assert(
    !messages.some(
      (m) => m.method.startsWith("thread/") || m.method === "turn/start",
    ),
  );
  assert.equal(seen.length, 0);
});

test("对话本地 Codex 常驻目录合并并发查询，断线重连，退出释放进程", async (t) => {
  const { call, provider, engine } = fixture(t);
  const { messages, state } = mockCodex(t);
  const choice = await provider(local);
  const query = { op: "chatCodexEfforts" as const, id: choice.providerId };
  await Promise.all([call(query), call(query)]);
  assert.deepEqual(
    messages
      .filter((m) => m.method === "model/list")
      .map((m) => m.params.cursor),
    [undefined, "next"],
  );
  await call(query);
  assert.equal(state.starts, 1);
  assert.equal(messages.filter((m) => m.method === "initialize").length, 1);
  assert.equal(messages.filter((m) => m.method === "account/read").length, 2);
  state.disconnect = true;
  await call(query);
  assert.equal(state.starts, 2);
  engine.close();
  await tick();
  assert.equal(state.ends, 2);
});

test("对话本地 Codex 已启用时启动预热，配置变化重新握手，停用释放", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "orbit-codex-runtime-"));
  const home = process.env.CODEX_HOME;
  t.after(() => {
    if (home === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = home;
    rmSync(root, { recursive: true, force: true });
  });
  process.env.CODEX_HOME = root;
  const file = join(root, "test.db");
  const { state, messages } = mockCodex(t);
  const first = fixture(t, file);
  const choice = await first.provider(local);
  first.engine.close();
  const { call, engine } = fixture(t, file);
  assert.equal(state.starts, 1);
  const query = { op: "chatCodexEfforts" as const, id: choice.providerId };
  await call(query);
  assert.equal(state.starts, 1);
  assert(!messages.some((m) => m.method === "turn/start"));
  fs.writeFileSync(join(root, "config.toml"), "# test");
  await call(query);
  assert.equal(state.starts, 2);
  fs.writeFileSync(join(root, "auth.json"), "{}");
  await call(query);
  assert.equal(state.starts, 3);
  await call({ op: "chatRemoveProvider", id: choice.providerId });
  await tick();
  assert.equal(state.ends, 3);
  engine.close();
});

test("对话本地 Codex 常驻聊天切换时退订，并发停止互不影响，已发送请求不重放", async (t) => {
  const { call, provider, end } = fixture(t);
  const { state, messages } = mockCodex(t);
  const choice = await provider(local);
  const send = { op: "chatSend" as const, choice, input };
  for (let i = 0; i < 2; i++)
    assert.equal((await end(await call(send))).status, "已完成");
  // mock 环境有一个 MCP，目录与禁用该 MCP 的普通对话使用不同启动参数。
  assert.equal(state.starts, 2);
  const threads = messages
    .filter((m) => m.method === "thread/unsubscribe")
    .map((m) => m.params.threadId);
  assert.equal(new Set(threads).size, 2);
  assert(messages.filter(m => m.method === "thread/start").every(m => m.params.ephemeral));
  state.hold = true;
  const id = await call(send);
  for (
    let i = 0;
    i < 80 && messages.filter((m) => m.method === "turn/start").length < 3;
    i++
  )
    await tick();
  state.hold = false;
  assert.equal((await end(await call(send))).status, "已完成");
  const active = (await call({ op: "chatRead", id })).turns.at(-1)!;
  await call({ op: "chatStop", id, turnId: active.id });
  assert.equal((await end(id)).status, "已停止");
  assert.equal(messages.find(m => m.method === "turn/interrupt")?.params.threadId, messages.filter(m=>m.method==="turn/start")[2].params.threadId);
  state.interruptTurn = true;
  assert.equal((await end(await call(send))).status, "失败");
  assert.equal(messages.filter((m) => m.method === "turn/start").length, 5);
});

test("对话本地 Codex 速度沿用原配置，逐轮切换快速和标准，过期选项不提交", async (t) => {
  const { call, end, state, messages, choice, providerId } = await accountBindingFixture(t);
  state.noMcp = true;
  state.serviceTiers = [{ id: "priority" }];
  const models = await call({ op: "chatCodexEfforts", id: providerId });
  assert.equal(models.find(m => m.model === "first")?.fastTier, "priority");
  assert.equal(models.find(m => m.model === "first")?.defaultSpeed, "standard");
  state.configuredSpeed = "priority";
  const fast = await call({ op: "chatCodexEfforts", id: providerId });
  assert.equal(fast.find(m => m.model === "first")?.defaultSpeed, "fast");
  assert.ok(fast.every(m => m.fastTier || !m.defaultSpeed));
  const send = { op: "chatSend" as const, input };
  let id: string | undefined;
  for (const [speed, tier] of [
    [undefined, undefined], ["fast", "priority"], ["standard", "default"], [undefined, undefined], ["fast", "fast"],
  ] as const) {
    if (tier === "fast") state.serviceTiers = [{ id: "fast" }];
    id = await call({ ...send, id, choice: { ...choice, speed } });
    const turn = await end(id);
    assert.equal(turn.status, "已完成", turn.error);
    assert.equal(turn.choice.speed, speed);
    const params = messages.findLast(m => m.method === "turn/start")!.params;
    assert.equal(params.serviceTierForTurn, tier);
    assert.equal(params.effort, undefined);
  }
  assert(!messages.some(m => m.params && "serviceTier" in m.params));
  messages.length = 0;
  state.serviceTiers = [{ id: "ultrafast" }];
  const rejected = await call({ ...send, choice: { ...choice, speed: "fast" } });
  assert.match((await end(rejected)).error!, /速度/);
  assert(!messages.some(m => m.method === "turn/start" || m.method === "thread/start"));
  assert(!request.safeParse({ ...send, choice: { ...choice, speed: "ultrafast" } }).success);
  assert(!request.safeParse({ ...send, choice: {
    ...choice, host: base.host, protocol: "responses", codexAuthId: undefined, speed: "fast",
  } }).success);
});

test("对话本地 Codex 原样发送新增档位，拒绝串用、过期档位和非本地请求越界", async (t) => {
  const { call, provider, end } = fixture(t);
  const { messages, state } = mockCodex(t);
  const choice = await provider({ ...local, models: ["first", "second"] });
  const requestData = { op: "chatSend" as const, input };
  for (const effort of ["persistent", "max", "ultra", "future-1"]) {
    const id = await call({ ...requestData, choice: { ...choice, effort } });
    const turn = await end(id);
    assert.equal(turn.status, "已完成");
    assert.equal(turn.choice.effort, effort);
    assert.equal(
      messages.findLast((m) => m.method === "turn/start")?.params.effort,
      effort,
    );
    for (const protocol of ["chat", "responses", "messages"]) {
      assert.equal(
        request.safeParse({
          ...requestData,
          choice: { ...choice, host: base.host, protocol, effort },
        }).success,
        false,
      );
    }
  }
  for (const effort of ["", "with spaces", "x\n", "a".repeat(65)]) {
    assert.equal(
      request.safeParse({ ...requestData, choice: { ...choice, effort } })
        .success,
      false,
    );
  }
  const id = await call({ ...requestData, choice });
  assert.equal((await end(id)).status, "已完成");
  assert(
    !Object.hasOwn(
      messages.findLast((m) => m.method === "turn/start")!.params,
      "effort",
    ),
  );
  messages.length = 0;
  state.efforts = ["high"];
  for (const [model, effort] of [
    ["second", "high"],
    ["first", "future-1"],
    ["first", "missing"],
  ]) {
    await call({ ...requestData, id, choice: { ...choice, model, effort } });
    const turn = await end(id);
    assert.equal(turn.status, "失败");
    assert.match(turn.error!, /推理强度/);
  }
  assert(
    !messages.some(
      (m) => m.method.startsWith("thread/") || m.method === "turn/start",
    ),
  );
  assert(!JSON.stringify(messages).includes(input.text));
});

test("对话本地 Codex 插件开关独立保存，移除插件时阻止子技能和旧草稿，应用与 MCP 仅按需显示", async (t) => {
  const { engine, provider, call, end, db, host } = fixture(t);
  // 偏好写入应通知工作台，目录读取和拒绝发送不能触发额外刷新。
  const refresh = t.mock.method(host, "refresh", () => {});
  const { messages } = mockCodex(t);
  const choice = await provider(local);
  const id = choice.providerId;
  const { entries, warnings } = await call({ op: "chatCodexDirectory" });
  assert.deepEqual(warnings, []);
  assert(!/private-command|private-env|SKILL.md/.test(JSON.stringify(entries)));
  const [plugin, skill] = entries;
  assert.equal(skill.parent, plugin.key);
  const shortcuts = { op: "chatCodexShortcuts" as const, id };
  assert.deepEqual(
    (await call(shortcuts)).map((s) => s.kind),
    ["插件", "技能"],
  );
  const mcp = entries.find((x) => x.kind === "MCP")!;
  const app = entries.find((x) => x.kind === "应用")!;
  await engine.handle({
    op: "pref",
    data: { codexItems: { [app.key]: "on", [mcp.key]: "on" } },
  });
  await engine.handle({
    op: "pref",
    data: { codexItems: { [plugin.key]: "removed" } },
  });
  assert.deepEqual(
    (await call(shortcuts)).map((s) => s.kind),
    ["应用", "MCP"],
  );
  assert.equal(db.settings().codexItems?.[mcp.key], "on");
  const list = { op: "chatCodexSkills" as const, id };
  assert.deepEqual((await call(list)).skills, []);
  const stale = await call({
    op: "chatSend",
    choice,
    input: {
      text: "$" + skill.name,
      files: [],
      skills: [{ name: skill.name, key: skill.key }],
    },
  });
  assert.match((await end(stale)).error!, /已停用/);
  await engine.handle({
    op: "pref",
    data: { codexItems: { [plugin.key]: "on", [skill.key]: "off" } },
  });
  assert.deepEqual((await call(list)).skills, []);
  await engine.handle({
    op: "pref",
    data: { codexItems: { [skill.key]: "on" } },
  });
  assert.equal((await call(list)).skills.length, 1);
  assert.equal(refresh.mock.callCount(), 4);
  assert(
    !messages.some((m) =>
      /write|turn\/start|command\/exec|plugin\/install$/.test(m.method),
    ),
  );
});

test("对话本地 Codex 动态技能与模式仅在显式选择时提交，失效或跨供应商时拒绝", async (t) => {
  const { call, provider, end, seen } = fixture(t);
  const { messages, state } = mockCodex(t);
  const choice = await provider({ ...local, models: ["first"] });
  const id = choice.providerId;
  const folder = mkdtempSync(join(tmpdir(), "orbit-skill-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  state.skillPath = join(folder, "SKILL.md");
  fs.writeFileSync(state.skillPath, "测试技能指令");
  const list = await call({ op: "chatCodexSkills", id });
  assert.deepEqual(
    list.skills.map((s) => s.name),
    ["example-42"],
  );
  assert(!JSON.stringify(list).includes("SKILL.md"));
  const { key, name } = list.skills[0];
  const modes = await call({ op: "chatCodexModes", id });
  assert.deepEqual(modes, [{ name: "Some Mode", mode: "plan" }]);
  assert(!messages.some((m) => m.method === "turn/start"));
  const data = {
    op: "chatSend" as const,
    choice: { ...choice, mode: "plan" as const },
    input: {
      text: "$example-42 帮我规划",
      files: [],
      skills: [{ key, name }],
      codexMode: modes[0].mode,
    },
  };
  for (const patch of [
    { skills: [{ key, name, path: "/evil" }] },
    { text: "$example-420" },
    {
      skills: [
        { key, name },
        { key, name },
      ],
    },
  ])
    assert(
      !request.safeParse({ ...data, input: { ...data.input, ...patch } })
        .success,
    );
  const thread = await call(data);
  const turn = await end(thread);
  assert.equal(turn.status, "已完成");
  assert(!JSON.stringify(turn).includes("SKILL.md"));
  const sent = messages.findLast((m) => m.method === "turn/start")!.params;
  assert.deepEqual(sent.input, [
    { type: "text", text: data.input.text, text_elements: [] },
    { type: "skill", name, path: state.skillPath },
    {
      type: "text",
      text: "本轮显式选择的技能 $example-42，请按以下说明处理用户请求。仅可使用对话和附件，缺少工具时明确说明。\n测试技能指令",
      text_elements: [],
    },
  ]);
  assert.equal((sent.collaborationMode as { mode: string }).mode, "plan");
  assert.equal(
    messages.filter((m) => m.method === "skills/list" && m.params.forceReload)
      .length,
    2,
  );
  messages.length = 0;
  state.skillEnabled = false;
  assert.match((await end(await call(data))).error!, /技能/);
  state.skillEnabled = true;
  state.mode = "next";
  assert.match((await end(await call(data))).error!, /协作模式/);
  assert(
    !messages.some(
      (m) => m.method === "thread/start" || m.method === "turn/start",
    ),
  );
  const other = await provider({ name: "other" });
  await assert.rejects(call({ ...data, choice: other }), /本地 Codex/);
  await assert.rejects(
    call({ op: "chatCodexSkills", id: other.providerId }),
    /本地 Codex/,
  );
  assert.equal(seen.length, 0);
  await call({ op: "chatSend", id: thread, choice, input });
  assert.equal((await end(thread)).status, "已完成");
  assert(
    !JSON.stringify(
      messages.find((m) => m.method === "thread/inject_items"),
    ).includes("SKILL.md"),
  );
  assert.deepEqual(
    messages.find((m) => m.method === "turn/start")!.params.input,
    [{ type: "text", text: input.text, text_elements: [] }],
  );
});

test("对话本地 Codex 隔离目录、验证与流式生成，只重放已完成历史和显式附件", async (t) => {
  const { call, provider, end, seen } = fixture(t);
  const { messages } = mockCodex(t);
  const choice = await provider({ ...local, models: ["first", "second"] });
  assert.equal(messages.length, 0);
  assert.deepEqual(await call({ op: "chatModels", data: local }), [
    "first",
    "second",
    "model-A",
    "model-B",
    "gpt-6.3-astra",
  ]);
  assert(!messages.some((m) => m.method === "turn/start"));
  assert.deepEqual(
    await call({ op: "chatTest", data: local, model: "first" }),
    { streaming: true },
  );
  assert.equal((await call({ op: "chatList" })).threads.length, 0);
  const check = messages.find((m) => m.method === "turn/start")!;
  assert.deepEqual(check.params.input, [
    { type: "text", text: "请只回复 OK", text_elements: [] },
  ]);
  const id = await call({
    op: "chatSend",
    choice: { ...choice, mode: "plan", effort: "high" },
    input: {
      text: "第一轮",
      files: [
        { name: "附件.txt", type: "text", data: "示例" },
        { name: "图.png", type: "image/png", data: "YWJj" },
      ],
    },
  });
  assert.equal((await end(id)).reply, "本机回复");
  const first = messages.findLast((m) => m.method === "thread/start")!.params;
  assert.match(String(first.baseInstructions), /Orbit/);
  assert.match(String(first.developerInstructions), /计划模式/);
  assert.doesNotMatch(String(first.developerInstructions), /commentary/);
  assert.equal(first.isolatedDynamicTools, true);
  assert.deepEqual((first.dynamicTools as { name: string }[]).map(tool => tool.name), ["orbit_ask_user"]);
  assert.equal(first.sandbox, "read-only");
  assert.equal(
    messages.findLast((m) => m.method === "turn/start")?.params.effort,
    "high",
  );
  await call({ op: "chatSend", id, choice, input });
  assert.equal((await end(id)).status, "已完成");
  const history = messages.find(
    (m) => m.method === "thread/inject_items",
  )!.params;
  assert.deepEqual(history.items, [
    {
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: "第一轮" },
        { type: "input_text", text: "附件「附件.txt」\n示例" },
        { type: "input_image", image_url: "data:image/png;base64,YWJj" },
      ],
    },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "本机回复" }],
    },
  ]);
  assert.equal(seen.length, 0);
});

test("对话本地 Codex 通用附件按轮取用，历史排除引用，换机只保留副本，禁止转发给网关", async (t) => {
  const { provider, call, end, seen, db } = fixture(t);
  const { messages, state } = mockCodex(t);
  const choice = await provider(local);
  const other = await provider({ name: "外部" });
  const file = { type: "file" as const, name: "材料.bin", data: "AAECAw==" };
  const reference = { ...file, data: "AAQF", slot: 9, chip: true as const };
  const prompt = { text: "比较文件", files: [file, reference] };
  state.readFiles = [2, 1, 3];
  const id = await call({ op: "chatSend", choice, input: prompt });
  const result = await end(id);
  assert.equal(result.status, "已完成", result.error);
  assert.deepEqual(result.input.files, prompt.files);
  assert.deepEqual(Object.values(result.operations!).map(op=>op.state), ["done", "done", "failed"]);
  assert.match(result.activity![1], /材料.bin/);
  const thread = messages.findLast((m) => m.method === "thread/start")!.params;
  assert.equal(thread.sandbox, "read-only");
  assert.deepEqual(thread.environments, []);
  assert.match(JSON.stringify(thread.dynamicTools), /orbit_read_attachment/);
  const sent = JSON.stringify(messages.findLast((m) => m.method === "turn/start")!.params);
  assert.match(sent, /@【文件9】/);
  assert.doesNotMatch(sent, /AAECAw==|AAQF|input_image|data:file/);
  assert.deepEqual(state.fileResults.map((r) => r.success), [true, true, false], state.fileResults[0]?.contentItems[0].text);
  assert.match(state.fileResults[0].contentItems[0].text, /000405$/);
  assert.match(state.fileResults[1].contentItems[0].text, /00010203$/);
  const exported = capturePortable(db, ["files"], "1.0.0", 1).data.files!;
  assert.deepEqual(exported.map((r) => r.file), prompt.files);
  assert.doesNotMatch(JSON.stringify(capturePortable(db, ["chat"], "1.0.0", 1)), /AAECAw==/);

  state.readFiles = [1, 2];
  await call({ op: "chatSend", id, choice: { ...choice, mode: "plan" }, input });
  assert.equal((await end(id)).status, "已完成");
  assert.deepEqual(state.fileResults.slice(-2).map((r) => r.success), [true, false]);
  assert.doesNotMatch(JSON.stringify(messages.findLast((m) => m.method === "thread/inject_items")), /文件9|AAQF/);
  await assert.rejects(call({ op: "chatSend", id, choice: other, input, confirmHistory: true }), /历史附件/);
  assert.equal(seen.length, 0);
  assert.equal((await call({ op: "chatRead", id })).turns.length, 2);
});

test("对话本地 Codex 常驻绑定账号合并目录预热，逐次验号并复查持久线程末轮", async (t) => {
  const { call, end, state, messages, choice, providerId, a, db } = await accountBindingFixture(t);
  state.noMcp = true;
  const query = call({ op: "chatCodexEfforts", id: providerId });
  const send = { op: "chatSend" as const, choice, input };
  const id = await call(send);
  await query;
  const first = await end(id);
  assert.equal(first.status, "已完成", first.error);
  assert.equal(state.starts, 1);
  await call({ ...send, id });
  const second = await end(id);
  assert.equal(second.status, "已完成", second.error);
  assert.equal(state.starts, 1);
  assert.equal(messages.filter(m => m.method === "initialize").length, 1);
  assert.equal(messages.filter(m => m.method === "account/read").length, 3);
  assert.equal(messages.filter(m => m.method === "thread/unsubscribe").length, 2);
  assert.equal(messages.filter(m => m.method === "thread/turns/list").length, 1);
  state.tips.set(db.nativeBinding(id, second.id).threadId, randomUUID());
  await call({ ...send, id });
  assert.match((await end(id)).error!, /不一致/);
  assert.equal(messages.filter(m => m.method === "turn/start").length, 2);
  await call({ op: "chatCodexEfforts", id: providerId });
  const before = state.starts;
  fs.writeFileSync(join(a.root, "config.toml"), "# changed");
  await call({ op: "chatCodexEfforts", id: providerId });
  assert.equal(state.starts, before + 1);
  fs.writeFileSync(join(a.root, "auth.json"), "{}");
  await call({ op: "chatCodexEfforts", id: providerId });
  assert.equal(state.starts, before + 2);
  await call({ op: "chatRemoveProvider", id: providerId });
  await tick();
  assert.equal(state.ends, state.starts);
});

test("对话本地 Codex 常驻预热期间停止一轮不打断目录，也不迟到补发", async (t) => {
  const { call, state, messages, choice, providerId, end } = await accountBindingFixture(t);
  state.noMcp = true;
  state.delayCatalog = true;
  const query = call({ op: "chatCodexEfforts", id: providerId });
  for (let i = 0; i < 80 && !state.resumeCatalog; i++) await tick();
  assert.ok(state.resumeCatalog);
  const id = await call({ op: "chatSend", choice, input });
  await tick();
  assert.equal(state.starts, 1);
  const turn = (await call({ op: "chatRead", id })).turns[0];
  assert.equal(turn.progress?.stage, "连接服务");
  await call({ op: "chatStop", id, turnId: turn.id });
  assert.equal((await end(id)).status, "已停止");
  state.delayCatalog = false;
  state.resumeCatalog();
  assert.equal((await query)[0].model, "first");
  await tick();
  assert.ok(!messages.some(m => m.method === "turn/start"));
  assert.equal((await end(await call({ op: "chatSend", choice, input }))).status, "已完成");
  assert.equal(state.starts, 1);
  assert.equal(messages.filter(m => m.method === "turn/start").length, 1);
});

test("对话本地 Codex 常驻不同认证和代理线路不串用，撤销只清理目标账号", async (t) => {
  const { call, state, a, b, data, providerId } = await accountBindingFixture(t);
  const other = await call({ op: "chatSaveProvider", data: { ...data, name: "另一个", codexAuthId: b.id } });
  for (const id of [providerId, other, providerId, other])
    await call({ op: "chatCodexEfforts", id });
  assert.deepEqual(state.roots, [a.root, b.root]);
  await call({ op: "chatRemoveProvider", id: other });
  await tick();
  assert.equal(state.ends, 1);
  await call({ op: "chatCodexEfforts", id: providerId });
  assert.equal(state.starts, 2);
  await call({ op: "chatProxy", address: "127.0.0.1:17890" });
  await tick();
  assert.equal(state.ends, 2);
  await call({ op: "chatCodexEfforts", id: providerId });
  assert.equal(state.starts, 3);
  assert.equal(state.proxyRoutes.at(-1), "代理");
});

test("对话本地 Codex 普通聊天无 MCP 复用预检连接，有 MCP 独立禁用并复查", async (t) => {
  const { call, end, state, messages, choice } = await accountBindingFixture(t);
  for (const noMcp of [true, false]) {
    state.noMcp = noMcp;
    const starts = state.starts;
    const offset = messages.length;
    const turn = await end(await call({ op: "chatSend", choice, input }));
    assert.equal(turn.status, "已完成");
    // 第二轮复用预检进程，但启用 MCP 后必须另开已禁用对应服务的进程。
    assert.equal(state.starts - starts, 1);
    assert.equal(state.starts, noMcp ? 1 : 2);
    const methods = messages.slice(offset).map(m => m.method);
    assert.equal(methods.filter(m => m === "config/read").length, 2);
    assert.equal(methods.filter(m => m === "turn/start").length, 1);
    assert.equal(typeof turn.stats?.firstMessageMs, "number");
  }
});

test("对话本地 Codex 普通聊天自动接收图片、复用最近生成图并按能力回退", async (t) => {
  const { call, end, state, messages, choice } = await accountBindingFixture(t);
  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const item = {
    type: "imageGeneration",
    id: "pic",
    status: "completed",
    result: png,
    savedPath: "/private/image",
  };
  const method = "item/completed";
  state.imageOnly = true;
  state.events = [
    {
      method: "item/started",
      params: { item: { ...item, status: "in_progress", result: "" } },
    },
    { method, params: { turnId: "old", item: { ...item, id: "wrong" } } },
    { method, params: { threadId: "other", item: { ...item, id: "wrong" } } },
    { method, params: { item } },
    { method, params: { item } },
  ];
  const id = await call({
    op: "chatSend",
    input,
    choice,
  });
  const first = await end(id);
  assert.equal(first.status, "已完成");
  assert.deepEqual(first.generatedImages, ["data:image/png;base64," + png]);
  assert.doesNotMatch(JSON.stringify(first), /private\/image/);
  const start = messages.find((m) => m.method === "thread/start")!.params;
  assert.equal(start.baseInstructions, undefined);
  assert.doesNotMatch(String(start.developerInstructions), /commentary|image_generation|Orbit 的对话助手/);
  assert.match(String(start.developerInstructions), /禁止访问本机文件系统/);
  assert.equal(first.stats?.firstMessageMs, undefined);
  assert.equal(start.sandbox, "read-only");
  assert.deepEqual(start.environments, []);
  assert.deepEqual(first.activity, ["已生成图片"]);
  assert.equal(
    messages.find((m) => m.method === "thread/start")?.params
      .isolatedDynamicTools,
    false,
  );
  state.imageOnly = false;
  state.events = [];
  await call({ op: "chatSend", id, choice, input: { text: "这张图里有什么？", files: [] } });
  const answer = await end(id);
  assert.equal(answer.reply, "本机回复");
  assert.equal(answer.generatedImages, undefined);
  assert.equal(answer.imageGeneration, undefined);
  assert.equal(messages.some(m=>m.method==="thread/inject_items"), false);
  assert.equal(messages.findLast(m=>m.method==="turn/start")!.params.threadId,
    messages.find(m=>m.method==="turn/start")!.params.threadId);
  await call({ op: "chatSend", id, choice, input: { text: "看新图", files: [
    { type: "image/png", name: "new.png", data: "YWJj" },
  ] } });
  assert.equal((await end(id)).status, "已完成");
  assert.doesNotMatch(JSON.stringify(messages.filter(m=>m.method==="thread/inject_items")), /iVBOR/);
  state.imageData = png;
  state.events = [
    { method, params: { item: { ...item, result: "", fileId: "ref" } } },
  ];
  await call({ op: "chatSend", id, choice, input });
  assert.deepEqual((await end(id)).generatedImages, first.generatedImages);
  assert.equal(
    messages.find((m) => m.method === "thread/images/read")?.params.itemId,
    "pic",
  );
  state.imageData = "bad";
  await call({ op: "chatSend", id, choice, input });
  assert.equal((await end(id)).status, "失败");
  state.events = [];
  await call({ op: "chatSend", id, choice, input });
  // 服务端已完成但本地图片解析失败，不能静默把未核对的轮次当作有效上下文。
  assert.match((await end(id)).error!, /不一致/);
  assert.equal(messages.filter(m => m.method === "thread/start").length, 1);
  for (const reason of ["mcp", "unsupported", "plan"]) {
    state.keepMcp = reason === "mcp";
    state.canDraw = reason !== "unsupported";
    await call({ op: "chatSend", id, choice: reason === "plan" ? {...choice, mode:"plan"} : choice, input });
    assert.equal((await end(id)).reply, "本机回复");
    assert.equal(messages.findLast(m => m.method === "thread/start")?.params.isolatedDynamicTools, true);
    assert.doesNotMatch(JSON.stringify(messages.findLast(m=>m.method==="thread/inject_items")), /iVBOR/);
  }
});

test("对话本地 Codex 原生续聊、重启恢复、历史分叉、独立建议和按需搜索", async (t) => {
  const first = await accountBindingFixture(t);
  const { file, state, messages, choice } = first;
  state.canDraw = false;
  state.canSearch = true;
  state.events = [
    {method:"item/started",params:{item:{type:"reasoning",id:"r"}}},
    {method:"item/completed",params:{item:{type:"reasoning",id:"r",summary:["核实公开信息"]}}},
    {method:"item/started",params:{item:{type:"webSearch",id:"w",query:"公开资料"}}},
    {method:"item/completed",params:{item:{type:"webSearch",id:"w",query:"公开资料"}}},
    {method:"thread/prediction/updated",params:{result:{type:"completed",text:"请查看第一项。"}}},
  ];
  const send = {op:"chatSend" as const,choice,input};
  const id = await first.call(send);
  const one = await first.end(id);
  assert.deepEqual(one.activity,["核实公开信息","已搜索网页：公开资料"]);
  assert.equal(one.progress?.stage,"生成回复");
  assert.deepEqual(one.progress.completed, ["连接服务", "准备上下文", "等待响应"]);
  assert.equal(typeof one.progress.firstTextMs,"number");
  const start = messages.find(m=>m.method==="thread/start")!.params;
  assert.equal(start.ephemeral,false);
  assert.equal(start.useSearchMcp,false);
  const binding = first.db.nativeBinding(id,one.id);
  assert(binding);
  state.events = [];
  await first.call({...send,id});
  const two = await first.end(id);
  assert.equal(first.db.nativeBinding(id,two.id).threadId,binding.threadId);
  assert.equal(messages.filter(m=>m.method==="thread/start").length,1);
  const branch = await first.call({op:"chatFork",id,turnId:one.id,before:false});
  first.engine.close();
  const second = fixture(t,file);
  await second.call({...send,id});
  const three = await second.end(id);
  assert.equal(three.status,"已完成");
  assert.equal(messages.find(m=>m.method==="thread/resume")?.params.threadId,binding.threadId);
  assert.deepEqual(messages.findLast(m=>m.method==="turn/start")?.params.environments,[]);
  await second.call({...send,id:branch});
  const forked = await second.end(branch);
  assert.equal(forked.status,"已完成");
  assert.equal(messages.find(m=>m.method==="thread/fork")?.params.lastTurnId,binding.turnId);
  for (const method of ["thread/start", "thread/resume", "thread/fork"]) {
    const params = messages.find(m => m.method === method)!.params;
    assert.equal(params.baseInstructions, undefined);
    assert.match(String(params.developerInstructions), /查询词/);
    assert.doesNotMatch(String(params.developerInstructions), /commentary|Orbit 的对话助手/);
  }
  assert.notEqual(second.db.nativeBinding(branch,forked.id).threadId,binding.threadId);
  assert(!messages.some(m=>m.method==="thread/inject_items"));
  const read = await second.call({op:"chatRead",id});
  assert.equal(read.turns[0].prediction,"请查看第一项。");
  assert.equal(read.turns[1].prediction,undefined);
  assert(!JSON.stringify(read).includes(binding.threadId));
  assert(!JSON.stringify(capturePortable(second.db,["chat"],"1.0.0",1)).includes(binding.threadId));
  const count = messages.length;
  state.busyWriter = true;
  await second.call({...send,id});
  const failed = await second.end(id);
  assert.equal(failed.status, "失败");
  assert.match(failed.error!, /占用/);
  assert.doesNotMatch(failed.error!, /private/);
  state.busyWriter = false;
  state.tips.set(binding.threadId, randomUUID());
  await second.call({...send,id,retry:failed.id});
  const changed = await second.end(id);
  assert.match(changed.error!, /不一致/);
  state.tips.delete(binding.threadId);
  await second.call({...send,id,retry:changed.id});
  const missing = await second.end(id);
  assert.match(missing.error!, /恢复/);
  assert(!messages.slice(count).some(m => ["thread/start", "thread/fork", "thread/inject_items", "turn/start"].includes(m.method)));
  state.tips.set(binding.threadId, second.db.nativeBinding(id,three.id).turnId);
  await second.call({...send,id,retry:missing.id});
  const retry = await second.end(id);
  assert.equal(retry.status,"已完成");
  assert.equal(second.db.nativeBinding(id,retry.id).threadId,binding.threadId);
  assert.equal(messages.filter(m=>m.method==="thread/start").length,1);
  second.engine.close();
});

test("对话本地 Codex 首次提交失败后仍复用已分配的线程", async t => {
  const { call, end, db, state, messages, choice } = await accountBindingFixture(t);
  const send = { op: "chatSend" as const, choice, input };
  state.rejectStart = true;
  const id = await call(send);
  const failed = await end(id);
  assert.equal(failed.status, "失败");
  assert.deepEqual(failed.progress?.completed, ["连接服务"]);
  assert.equal(failed.progress.stage, "准备上下文");
  assert.equal(typeof failed.stats?.connectionMs, "number");
  assert.equal(typeof failed.stats?.contextPrepMs, "number");
  state.rejectStart = false;
  await call({ ...send, id, retry: failed.id });
  const retry = await end(id);
  assert.equal(retry.status, "已完成", retry.error);
  assert.equal(messages.filter(m => m.method === "thread/start").length, 1);
  assert.equal(db.nativeBinding(id, retry.id).threadId, messages.find(m => m.method === "turn/start")!.params.threadId);
});

test("存储位置 · 混合模型迁移中退出，重启保留旧绑定并独立交接，恢复默认不重发", async (t) => {
  const first = await accountBindingFixture(t);
  const { file, messages, choice, state, a } = first;
  const dest = fs.realpathSync.native(mkdtempSync(join(tmpdir(), "orbit-mixed-")));
  t.after(() => rmSync(dest, { recursive: true, force: true }));
  const api = await first.provider({ name: "HTTP" });
  const send = { op: "chatSend" as const, choice, input, confirmHistory: true };
  const id = await first.call(send);
  const one = await first.end(id);
  assert.equal(one.status, "已完成", one.error);
  const binding = first.db.nativeBinding(id, one.id);
  const attachment = { name: "样本.txt", type: "text" as const, data: "示例材料" };
  // 模拟旧版本已经保存的混合会话。新版不再允许用布尔值直接跨目标转发。
  first.db.putChatTurn(id,{id:randomUUID(),time:one.time+1,status:"已完成",choice:api,providerName:"HTTP",
    reply:"接口回答",input:{text:"接口提问",files:[attachment]}});
  first.db.putChatThread({...first.db.chatThread(id),choice:api});
  const two = await first.end(id);
  assert.equal(two.status, "已完成", two.error);
  const read = { op: "chatStorage" as const, action: "read" as const };
  const initial = await first.call(read);
  const sub = join(...new Date(one.time).toISOString().slice(0, 10).split("-"), id);
  const original = join(initial.path, sub, "conversation.jsonl");
  await tick();
  assert(fs.existsSync(original));
  await first.engine.handle({ op: "chatStorage", action: "pick" }, dest);
  first.engine.close();
  const second = fixture(t, file);
  const custom = join(dest, "Orbit Sessions");
  const target = join(custom, sub, "conversation.jsonl");
  assert.equal((await second.call(read)).path, custom);
  await tick();
  assert(!fs.existsSync(original));
  const lines = fs.readFileSync(target, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(lines.map(line => line.protocol), ["codex", "codex", "chat", "chat"]);
  assert.equal(fs.readFileSync(join(custom, sub, lines[2].attachments[0].path), "utf8"), attachment.data);
  assert.deepEqual(second.db.nativeBinding(id, one.id), binding);
  assert.equal(messages.filter(m => m.method === "turn/start").length, 1);
  const review=await reviewedHandoff(second.engine,id,{ ...choice,model:"model-B" },input.text,r=>r.from==="第 2 轮");
  await review.send();
  const three = await second.end(id);
  assert.equal(three.status, "已完成", three.error);
  assert.notEqual(second.db.nativeBinding(id, three.id).threadId, binding.threadId);
  assert.deepEqual(second.db.nativeBinding(id,one.id),binding);
  assert.deepEqual(new Set(state.roots), new Set([a.root]));
  assert.equal(messages.filter(m => m.method === "thread/inject_items").length,0);
  assert.match(review.review.body,/接口提问/);
  assert.doesNotMatch(review.review.body,/接口回答|示例材料/);
  await second.call({ op: "chatStorage", action: "reset" });
  await tick();
  assert.equal((await second.call(read)).path, initial.path);
  assert.deepEqual(fs.readdirSync(custom), []);
  assert.match(fs.readFileSync(original, "utf8"), /model-B/);
  assert.equal(messages.filter(m => m.method === "turn/start").length, 2);
  assert.equal(second.db.chatTurns(id).length, 3);
});

test("对话本地 Codex 切换接口后只携带选定中间回答，账号变化不会开新线程", async t => {
  const { engine,call, provider, end, queue, db, messages, state, choice } = await accountBindingFixture(t);
  const api = await provider({ name: "HTTP" });
  const send = { op: "chatSend" as const, choice, input, confirmHistory: true };
  const id = await call(send);
  const first = await end(id);
  queue.push(answer("中间回答"));
  await (await reviewedHandoff(engine,id,api,"中间问题",()=>false)).send();
  assert.equal((await end(id)).status, "已完成");
  state.rejectStart = true;
  const back = { ...send, id, choice: { ...choice, model: "model-B" } };
  const second=await reviewedHandoff(engine,id,back.choice,input.text,r=>r.kind==="回复");
  await second.send();
  const rejected = await end(id);
  assert.equal(rejected.status, "失败");
  state.rejectStart = false;
  await call({ ...back,input:rejected.input,retry: rejected.id });
  const next = await end(id);
  assert.equal(next.status, "已完成", next.error);
  assert.notEqual(db.nativeBinding(id,next.id).threadId,db.nativeBinding(id,first.id).threadId);
  assert.equal(messages.filter(m=>m.method==="thread/inject_items").length,0);
  assert.match(next.input.text,/中间回答/);
  assert.doesNotMatch(next.input.text,/本机回复/);
  const started=messages.filter(m=>m.method==="thread/start").length;
  state.reviewAccount="test-B";
  await call({...send,id});
  assert.match((await end(id)).error!,/账号/);
  assert.equal(messages.filter(m=>m.method==="thread/start").length,started);
});

test("对话本地 Codex 线程后续添加通用附件保持原编号，旧线程缺少工具时不拆分", async t => {
  const { call, end, db, messages, state, choice } = await accountBindingFixture(t);
  const send = { op: "chatSend" as const, choice, input };
  const id = await call(send);
  const first = await end(id);
  const file = { name: "example.bin", type: "file" as const, data: "AAEC" };
  state.readFiles = [1];
  await call({ ...send, id, input: { text: "读附件", files: [file] } });
  const second = await end(id);
  assert.equal(second.status, "已完成", second.error);
  assert.match(state.fileResults[0].contentItems[0].text, /000102$/);
  assert.equal(db.nativeBinding(id, first.id).threadId, db.nativeBinding(id, second.id).threadId);
  assert.equal(messages.filter(m => m.method === "thread/start").length, 1);
  state.readFiles = [];
  const old = await call(send);
  const prior = await end(old);
  db.putNativeBinding(old, prior.id, { ...db.nativeBinding(old, prior.id), attachments: false });
  await call({ ...send, id: old, input: { text: "读附件", files: [file] } });
  assert.match((await end(old)).error!, /原 Codex 线程不支持/);
  assert.equal(messages.filter(m => m.method === "thread/start").length, 2);
});

test("对话交互 · 预览首轮不拼接偏好、不等待回答，手动继续后恢复桌面行为", async (t) => {
  const { call, choice, end, messages } = await accountBindingFixture(t);
  await call({
    op: "templateSave",
    scope: "default",
    value: {
      ...emptyTemplates.personal,
      extra: "预览外的内容",
      automatic: true,
    },
  });
  const send = {
    op: "chatSendPreview" as const,
    choice,
    text: "本次确认的文字",
  };
  assert.equal(request.safeParse({ ...send, id: randomUUID() }).success, false);
  const id = await call(send);
  const first = await end(id);
  assert.equal(first.status, "已完成", first.error);
  const start = messages.find((m) => m.method === "thread/start")!.params;
  assert.deepEqual(start.dynamicTools, []);
  assert.equal(start.isolatedDynamicTools, true);
  assert.equal(start.config, undefined);
  assert.doesNotMatch(
    JSON.stringify(messages),
    /预览外的内容|不要将沉默或跳过当成同意/,
  );
  assert.deepEqual(
    messages.find((m) => m.method === "turn/start")!.params.input,
    [{ type: "text", text: send.text, text_elements: [] }],
  );
  await call({ op: "chatSend", choice, id, input });
  assert.equal((await end(id)).status, "已完成");
  assert.match(
    JSON.stringify(
      messages.findLast((m) => m.method === "turn/start")!.params.input,
    ),
    /预览外的内容/,
  );
});

test("对话交互 · 原生操作逐项回看且不暴露参数、工作目录和私有工具输出", async (t) => {
  const { call, state, choice, end } = await accountBindingFixture(t);
  const operations = [
    {
      type: "mcpToolCall",
      id: "m",
      tool: "list",
      error: { message: "不应显示的路径" },
    },
    { type: "dynamicToolCall", id: "d", tool: "details", success: false },
    { type: "commandExecution", id: "c", command: "pnpm test", exitCode: 2 },
    { type: "fileChange", id: "p", status: "declined" },
  ];
  state.events = operations.flatMap((item) => [
    {
      method: "item/started",
      params: { item: { type: item.type, id: item.id, tool: item.tool } },
    },
    {
      method: "item/completed",
      params: {
        item: {
          arguments: "不应显示的参数",
          contentItems: "不应显示的输出",
          cwd: "不应显示的目录",
          status: "failed",
          ...item,
        },
      },
    },
  ]);
  const turn = await end(await call({ op: "chatSend", choice, input }));
  assert.equal(turn.status, "已完成", turn.error);
  assert.equal(turn.stats?.toolCalls, 4);
  assert.deepEqual(
    Object.values(turn.operations!).map((o) => [o.kind, o.state, o.error]),
    [
      ["tool", "failed", "工具未返回有效结果"],
      ["tool", "failed", "工具未返回有效结果"],
      ["command", "failed", "命令退出码 2"],
      ["edit", "failed", "本次操作未获批准"],
    ],
  );
  assert.doesNotMatch(JSON.stringify(turn), /不应显示/);
});

for (const protocol of ["chat", "responses", "messages"] as const) {
  test(
    "对话交互 · " +
      protocol +
      " 只在当前请求应用已启用的偏好，保留项目覆盖和本轮跳过",
    async (t) => {
      const { call, provider, end, seen, queue, db } = fixture(t);
      const choice = await provider({ protocol });
      const projectId = await call({
        op: "chatProject",
        name: "交互",
        pinned: false,
      });
      const prefs = {
        ...emptyTemplates.personal,
        extra: "默认偏好样本",
        automatic: true,
      };
      await call({ op: "templateSave", scope: "default", value: prefs });
      const current = await call({
        op: "templateSave",
        scope: projectId,
        value: { ...prefs, extra: "项目偏好样本", automatic: undefined },
      });
      /** 针对三种 HTTP 协议返回最小有效答复。 */
      const response = () =>
        protocol === "chat"
          ? answer()
          : protocol === "responses"
            ? Response.json({ output_text: "回复" })
            : Response.json({ content: [{ type: "text", text: "回复" }] });
      queue.push(response(), response(), response(), response());
      const standalone = await call({ op: "chatSend", choice, input });
      assert.equal((await end(standalone)).status, "已完成");
      const id = await call({ op: "chatSend", choice, input, projectId });
      assert.equal((await end(id)).status, "已完成");
      await call({
        op: "templateSave",
        scope: projectId,
        revision: current.revision,
        value: { ...prefs, extra: "项目偏好样本" },
      });
      await call({ op: "chatSend", choice, id, input });
      assert.equal((await end(id)).status, "已完成");
      await call({
        op: "chatSend",
        choice,
        id,
        input: { ...input, skipPreference: true },
      });
      assert.equal((await end(id)).status, "已完成");
      const payloads = seen.map((message) => JSON.stringify(message.body));
      assert.equal(payloads.length, 4);
      for (const body of payloads) {
        assert.match(body, /不要将沉默或跳过当成同意/);
        assert.match(body, /导出 CSV.*只保存为 TXT.*图像预览只能下载 PNG/);
        assert.doesNotMatch(body, /request_user_input_async|orbit_ask_user/);
      }
      assert.match(payloads[0], /默认偏好样本/);
      assert.doesNotMatch(payloads[1], /偏好样本/);
      assert.equal(payloads[2].split("项目偏好样本").length, 2);
      assert.doesNotMatch(payloads[2], /默认偏好样本/);
      assert.doesNotMatch(payloads[3], /偏好样本/);
      assert.doesNotMatch(
        JSON.stringify([...db.chatTurns(id), ...db.chatTurns(standalone)]),
        /偏好样本/,
      );
    },
  );
}

test("主机生效 · 受管搜索限制、普通消息的真实配置和钩子重读", async (t) => {
  const { engine, choice, call, messages, end, a, b } = await accountBindingFixture(t);
  const host = (action: import("../../packages/protocol/src").SettingsCommand["action"], id = a.id) =>
    engine.handle({ op: "hostSettings", host: id, action }) as Promise<
      import("../../packages/protocol/src").HostOverview
    >;
  const settings = { verbosity: "高", summary: "简洁", webSearch: "缓存" } as const;
  await assert.rejects(
    host({ kind: "generation", settings: { ...settings, webSearch: "实时" } }),
    /策略/,
  );
  assert.deepEqual((await host({ kind: "generation", settings })).defaults, settings);
  assert.equal((await host({ kind: "inspect" }, b.id)).defaults, undefined);
  const id = await call({ op: "chatSend", choice, input });
  const turn = await end(id);
  assert.equal(turn.status, "已完成", turn.error);
  const start = messages.findLast((m) => m.method === "thread/start")!.params;
  assert.deepEqual(start.config, {
    web_search: "cached",
    model_verbosity: "high",
    "features.default_mode_request_user_input": true,
  });
  assert.equal(messages.findLast((m) => m.method === "turn/start")!.params.summary, "concise");
  const before = await host({ kind: "handlers" });
  assert.equal(before.handlers[0].approved, false);
  const ids = before.handlers.map((h) => h.id);
  await host({ kind: "trust", ids, trust: true });
  assert.equal((await host({ kind: "handlers" })).handlers[0].approved, true);
  assert.equal((await host({ kind: "handlers" }, b.id)).handlers[0].approved, false);
  assert.equal((await host({ kind: "trust", ids, trust: false })).handlers[0].approved, false);
  assert.equal((await host({ kind: "generation", settings: null })).defaults, undefined);
});
test("主机生效 · 持续模式只追加一次，计划外提问和建议均可关闭", async (t) => {
  const { db, state, call, choice, messages } = await accountBindingFixture(t);
  const more = { ...input, continuePlan: true as const };
  await assert.rejects(call({ op: "chatSend", choice, input: more }), /续跑/);
  db.setPrefs({
    ...db.settings(),
    appliedPreferences: { persistent: true, questions: false, predictions: false },
  });
  state.events.push({
    method: "turn/plan/updated",
    params: { plan: [{ status: "pending", step: "待确认细节" }] },
  });
  const id = await call({ op: "chatSend", choice, input: more, suggest: true });
  for (let i = 0; i < 180; i++) {
    await tick();
    const turns = db.chatTurns(id);
    if (turns.length === 2 && turns[1].status === "已完成") break;
  }
  const turns = db.chatTurns(id);
  assert.equal(turns.length, 2, turns[0].error);
  assert.equal(turns[1].status, "已完成", turns[1].error);
  assert.equal(turns[1].input.continuePlan, undefined);
  assert.equal(messages.filter((m) => m.method === "turn/start").length, 2);
  assert.doesNotMatch(
    JSON.stringify(messages.find((m) => m.method === "thread/start")?.params),
    /default_mode_request_user_input.*true/,
  );
});

test("主机生效 · 长任务只在原授权轮数内续跑，计划全部完成立即停止", async (t) => {
  const { db, state, call, choice } = await accountBindingFixture(t);
  db.setPrefs({ ...db.settings(), appliedPreferences: { persistent: true } });
  for (const status of ["pending", "completed"]) {
    state.events = [{ method: "turn/plan/updated", params: { plan: [{ status, step: "核对" }] } }];
    const id = await call({ op: "chatSend", choice, input: { ...input, continuePlan: 3 } });
    const expected = status === "pending" ? 4 : 1;
    for (let i = 0; i < 250; i++) {
      await tick();
      const turns = db.chatTurns(id);
      if (turns.length >= expected && turns.at(-1)?.status === "已完成") break;
    }
    const turns = db.chatTurns(id);
    assert.equal(turns.length, expected);
    assert.ok(turns.every((turn) => turn.status === "已完成"));
    assert.ok(turns.slice(1).every((turn) => !turn.input.continuePlan && turn.input.skipPreference));
  }
});

test("主机生效 · 独立账号记忆与风格进入原生请求，跨号、单聊、跳过与清除隔离", async (t) => {
  const { call, choice, a, b, db, end, messages, engine, state } = await accountBindingFixture(t);
  const profile = (
    host: string,
    action: import("../../packages/protocol/src").HostProfileCommand["action"],
  ) =>
    engine.handle({ op: "hostProfile", host, action }) as Promise<
      import("../../packages/protocol/src").HostProfile
    >;
  const read = (host = a.id) => profile(host, { kind: "read" });
  const initial = await read();
  assert.equal(initial.enabled, false);
  const style = {
    tone: "专业可靠",
    warmth: "更多",
    enthusiasm: "更少",
    emoji: "更少",
    visuals: "简洁",
    format: "更多",
  } as const;
  await profile(a.id, {
    kind: "apply",
    enabled: true,
    tools: false,
    style,
    instructions: "用中文概括",
    sendInstructions: true,
    revision: initial.revision,
  });
  const send = async (text: string, id?: string, skip = false) => {
    const key = await call({
      op: "chatSend",
      choice,
      id,
      input: { text, files: [], ...(skip && { skipPreference: true as const }) },
    });
    const turn = await end(key);
    assert.equal(turn.status, "已完成", turn.error);
    return {
      key,
      sent: JSON.stringify(messages.findLast((m) => m.method === "turn/start")!.params.input),
    };
  };
  const first = await send("记住：我喜欢山茶花");
  assert.deepEqual((await read()).entries, ["我喜欢山茶花"]);
  for (const token of [
    "专业可靠",
    "亲切程度 · 更多",
    "热情程度 · 更少",
    "表情符号 · 更少",
    "可视化回答",
    "标题和列表 · 更多",
    "用中文概括",
  ])
    assert.ok(first.sent.includes(token), token);
  assert.deepEqual((await read(b.id)).entries, []);
  assert.equal((await read(b.id)).enabled, false);
  const next = await send("我喜欢什么");
  assert.match(next.sent, /山茶花/);
  assert.doesNotMatch(JSON.stringify(db.chatTurns(next.key)), /山茶花|专业可靠/);
  assert.doesNotMatch((await send("记住：我喜欢玫瑰花", next.key, true)).sent, /山茶花|专业可靠/);
  await profile(a.id, {
    kind: "policy",
    revision: (await read()).revision,
    id: next.key,
    policy: { use: false, contribute: false },
  });
  assert.doesNotMatch((await send("记住：只回答数字", next.key)).sent, /山茶花/);
  assert.deepEqual((await read()).entries, ["我喜欢山茶花"]);
  await assert.rejects(
    profile(b.id, {
      kind: "policy",
      revision: (await read(b.id)).revision,
      id: next.key,
      policy: { use: true, contribute: true },
    }),
  );
  // 即使模型未声明搜索能力、界面未展示进度，收到工具事件也必须尊重贡献开关。
  const search = { type: "webSearch", id: "query", query: "公开资料" };
  state.events.push({ method: "item/started", params: { item: search } });
  await send("记住：工具聊天内容");
  assert.deepEqual((await read()).entries, ["我喜欢山茶花"]);
  await profile(a.id, {
    kind: "apply",
    enabled: true,
    tools: true,
    style,
    instructions: "用中文概括",
    sendInstructions: true,
    revision: (await read()).revision,
  });
  state.events.push({ method: "item/started", params: { item: search } });
  await send("记住：工具聊天内容");
  assert.deepEqual((await read()).entries, ["我喜欢山茶花", "工具聊天内容"]);
  await send("记住：密码是测试数据");
  assert.equal((await read()).entries.length, 2);
  await assert.rejects(profile(a.id, { kind: "clear", revision: initial.revision }));
  await profile(a.id, { kind: "clear", revision: (await read()).revision });
  assert.doesNotMatch((await send("再试一次")).sent, /山茶花/);
});

test("对话交互 · 原生恢复和分支用本轮偏好，后台建议保持隔离", async (t) => {
  const { call, choice, end, messages, db } = await accountBindingFixture(t);
  await call({
    op: "templateSave",
    scope: "default",
    value: { ...emptyTemplates.personal, salutation: "小明", extra: "用简短标题", automatic: true },
  });
  const id = await call({ op: "chatSend", choice, input });
  const turn = await end(id);
  assert.equal(turn.status, "已完成");
  const fork = await call({
    op: "chatFork",
    id,
    turnId: turn.id,
    before: false,
  });
  await call({
    op: "chatSend",
    choice,
    id,
    input: { ...input, skipPreference: true },
  });
  assert.equal((await end(id)).status, "已完成");
  await call({ op: "chatSend", choice, id: fork, input, suggest: true });
  assert.equal((await end(fork)).status, "已完成");
  for (let i = 0; i < 80 && !db.chatTurns(fork).at(-1)?.prediction; i++)
    await tick();
  const sends = messages.filter((m) => m.method === "turn/start");
  assert.deepEqual(
    sends.map((m) => JSON.stringify(m.params.input).includes("用简短标题")),
    [true, false, true, false],
  );
  assert.deepEqual(
    sends.map((m) => JSON.stringify(m.params.input).includes("「小明」")),
    [true, false, true, false],
  );
  for (const salutation of ["名称\n其他指令", "长".repeat(65)])
    assert.equal(request.safeParse({
      op: "templateSave", scope: "default", value: { ...emptyTemplates.personal, salutation },
    }).success, false);
  assert.doesNotMatch(JSON.stringify(db.chatTurns(id)), /小明/);
  for (const method of ["thread/start", "thread/fork", "thread/resume"]) {
    const item = messages.find((m) => m.method === method)!;
    assert.deepEqual(item.params.config, {
      "features.default_mode_request_user_input": true,
    });
    assert.doesNotMatch(JSON.stringify(item.params), /用简短标题/);
  }
  const suggestion = messages.findLast((m) => m.method === "thread/start")!;
  assert.deepEqual(suggestion.params.dynamicTools, []);
  assert.equal(suggestion.params.config, undefined);
});

// 与 CLI 的公开提问结构一致。协议编号必须留在引擎，不能作为页面的答复句柄。
const sampleQuestions = [
  {
    id: "format-private",
    header: "格式",
    question: "选哪种格式？",
    isOther: true,
    isSecret: false,
    options: [
      { label: "表格", description: "便于比较" },
      { label: "短文", description: "" },
    ],
  },
  {
    id: "note-private",
    header: "补充",
    question: "还有哪些要求？",
    isOther: true,
    isSecret: false,
    options: null,
  },
];

/** 等待真实反向请求到达，保证测试使用页面可取得的票据作答。 */
async function waitQuestion(
  call: ReturnType<typeof fixture>["call"],
  id: string,
) {
  for (let i = 0; i < 80; i++) {
    const read = await call({ op: "chatRead", id });
    if (read.questions?.length) return read.questions[0];
    await tick();
  }
  throw Error("未收到提问");
}

test("对话交互 · 隔离计划通过专用工具提问，原连接答复且不开放执行权限", async (t) => {
  const { call, state, messages, choice, end } = await accountBindingFixture(t);
  state.isolatedQuestion = true;
  state.ask = { questions: sampleQuestions };
  const id = await call({
    op: "chatSend",
    input,
    choice: { ...choice, mode: "plan" },
  });
  const question = await waitQuestion(call, id);
  assert.equal(question.blocking, true);
  await call({
    op: "chatAnswer",
    id,
    turnId: question.turnId,
    nonce: question.nonce,
    answers: [{ option: 0 }, { text: "按模块归纳" }],
  });
  const result = await end(id);
  assert.equal(result.status, "已完成", result.error);
  const start = messages.find((m) => m.method === "thread/start")!.params;
  assert.equal(start.isolatedDynamicTools, true);
  assert.equal(start.approvalPolicy, "never");
  assert.equal(start.sandbox, "read-only");
  assert.deepEqual(
    (start.dynamicTools as { name: string }[]).map((t) => t.name),
    ["orbit_ask_user"],
  );
  assert.deepEqual(state.answers, [
    {
      success: true,
      contentItems: [
        {
          type: "inputText",
          text: JSON.stringify({
            answers: {
              "format-private": { answers: ["表格"] },
              "note-private": { answers: ["按模块归纳"] },
            },
          }),
        },
      ],
    },
  ]);
});

test("对话交互 · 待确认选项只补公开缺项，短答按实际字母或顺序，绝不复述模型承诺", () => {
  const options = [
    { label: "B 我来生成完整周报", description: "保留所有项目" },
    { label: "C. 先核对时间", description: "" },
  ];
  const awaitingReply = [[{ header: "", question: "用哪种方式？", options }]];
  const turn = { reply: "Boss，等你确认。", status: "已完成" as const, awaitingReply };
  assert.equal(questionChoiceText(options, 0), "我选 B。");
  assert.equal(questionChoiceText(options, 1), "我选 C。");
  assert.equal(questionChoiceText([options[0], options[0]], 1), "我选第 2 项。");
  assert.equal(questionChoiceText([{ label: "我将逐条核对", description: "" }], 0), "我选第 1 项。");
  assert.equal(publicChatReply(turn), "Boss，等你确认。\n\n用哪种方式？\n- B 我来生成完整周报　保留所有项目\n- C. 先核对时间");
  const partial = { ...turn, reply: "用哪种方式？\n- C. 先核对时间" };
  const whole = publicChatReply(partial);
  assert.equal(whole, partial.reply + "\n\n- B 我来生成完整周报　保留所有项目");
  assert.equal(publicChatReply({ ...turn, reply: whole }), whole);
  assert.equal(publicChatReply({ ...turn, status: "生成中" }), turn.reply);
  assert.equal(publicChatReply({ ...turn, status: "失败" }), turn.reply);
  assert.equal(listsAllChoices("Boss，等确认", [[{ ...awaitingReply[0][0], options: [{label:"B", description:""}] }]]), false);
  assert.equal(listsAllChoices("B 我来生成完整周报、C. 先核对时间", awaitingReply), true);
  const typed = { ...turn, awaitingReply: [[{ header: "", question: "要核对哪一天？", options: [] }]] };
  assert.equal(publicChatReply(typed), turn.reply + "\n\n要核对哪一天？");
});

// CLI 公开异步消息的题面和选项与传统反向请求结构不同，phase 不能用来判断是否正式结束。
const asyncQuestions = [
  { title: "选哪种格式？", options: ["表格 (Recommended)", "短文"] },
  { title: "还有哪些要求？", options: null },
];

/** 复现异步消息的原生帧，正文故意放入选项回显，验证不会同时显示两份。 */
function asyncMessage(id: string, extra: Record<string, unknown> = {}) {
  return {
    method: "item/completed",
    params: {
      item: {
        id,
        type: "agentMessage",
        phase: "final_answer",
        delivery: "async",
        questions: asyncQuestions,
        text: "重复的题面和选项",
        ...extra,
      },
    },
  };
}

test("对话交互 · 题面和卡片同步，旧轮和重复帧无效，回执匹配后原位记为已答", async (t) => {
  const { call, state, messages, choice, end, db } =
    await accountBindingFixture(t);
  state.hold = true;
  const event = asyncMessage("public-question");
  state.events = [
    {
      ...event,
      params: { ...asyncMessage("wrong-turn").params, turnId: "other" },
    },
    {
      ...event,
      params: { ...asyncMessage("wrong-thread").params, threadId: "other" },
    },
    {
      method: "item/agentMessage/delta",
      params: { itemId: "public-question", delta: "重复的题面" },
    },
    event,
    event,
    asyncMessage("same-question"),
    asyncMessage("notice", { text: "并行整理进度", questions: [] }),
  ];
  const id = await call({ op: "chatSend", choice, input });
  const card = await waitQuestion(call, id);
  assert.equal(card.blocking, false);
  assert.deepEqual(
    card.questions.map((q) => q.question),
    asyncQuestions.map((q) => q.title),
  );
  assert.equal(card.questions[0].options[0].label, "表格 (Recommended)");
  /** 仅从当前线程的真实引擎快照取值，避免在用例里拼接卡片。 */
  const read = () => call({ op: "chatRead", id });
  const view = await read();
  assert.equal(view.questions?.length, 1);
  assert.equal(view.steerReady, false);
  assert.equal(view.turns.at(-1)?.reply, "");
  const questionLine = asyncQuestions.map(q => q.title).join("\n");
  assert.deepEqual(view.turns.at(-1)?.activity, [questionLine, "并行整理进度"]);
  assert.deepEqual((await call({ op: "chatProgress", id }))?.activity, view.turns.at(-1)?.activity);
  assert.doesNotMatch(
    JSON.stringify(view.turns),
    /重复的题面|Recommended|public-question|nonce/,
  );
  assert.equal((await call({ op: "chatList" })).pendingQuestions?.[id], 1);
  const submit = {
    op: "chatAnswer" as const,
    id,
    nonce: card.nonce,
    turnId: card.turnId,
    answers: [{ option: 0 }, { text: "原样保留 (Recommended)" }],
  };
  await assert.rejects(call({ ...submit, turnId: randomUUID() }));
  await assert.rejects(call({ ...submit, answers: [{ option: 0 }] }));
  await assert.rejects(
    call({ ...submit, answers: [{ option: 20 }, { text: "补充" }] }),
  );
  assert.equal(
    messages.some((m) => m.method === "turn/steer"),
    false,
  );
  state.expectedSteer =
    "本轮问题的回答\n1. 表格 (Recommended)\n2. 原样保留 (Recommended)";
  state.rejectSteer = true;
  await assert.rejects(call(submit), /未确认/);
  const rejected = await read();
  assert.equal(rejected.questions?.[0].nonce, card.nonce);
  assert.equal(rejected.turns.at(-1)?.activity?.[0], questionLine);
  assert.doesNotMatch(JSON.stringify(rejected.turns), /你的回答/);
  state.rejectSteer = false;
  await call(submit);
  const turn = await end(id);
  assert.equal(turn.status, "已完成", turn.error);
  assert.equal(turn.reply, "接收完成");
  assert.equal(turn.input.text, input.text);
  assert.equal(turn.awaitingReply, undefined);
  assert.deepEqual(turn.activity, [
    "选哪种格式？\n你的回答 · 表格（推荐）\n还有哪些要求？\n你的回答 · 原样保留 (Recommended)",
    "并行整理进度",
  ]);
  await assert.rejects(call(submit));
  assert.equal(messages.filter((m) => m.method === "turn/start").length, 1);
  assert.equal(messages.filter((m) => m.method === "turn/steer").length, 2);
  assert.doesNotMatch(
    JSON.stringify(db.chatTurns(id)),
    /重复的题面|public-question|nonce/,
  );
  const start = String(
    messages.find((m) => m.method === "thread/start")?.params
      .developerInstructions,
  );
  assert.match(start, /request_user_input_async/);
  assert.match(start, /不能执行本地代码/);
  assert.match(start, /禁止为了等待回答而休眠/);
  assert.match(start, /收到回答后按用户的选择继续执行/);
  assert.match(start, /一句短话.*直接提问.*代价只写进选项.*无需额外资料.*推荐项排首位.*明写「推荐」/);
  assert.match(start, /核心目标.*指定的主体/);
  assert.match(start, /只保存为 TXT.*图像预览只能下载 PNG.*复制源码/);
  assert.match(start, /导出 CSV.*内嵌预览.*客户端支持预览不等于你已验证/);
  assert.doesNotMatch(start, /毁灭博士|DOOM|参考图/);
});

test("对话交互 · 正文重连只替换未完成片段，不丢已确认的进展、回答和前文", async (t) => {
  const { call, state, choice, end, messages, db } = await accountBindingFixture(t);
  state.hold = true;
  state.events = [
    { method: "item/completed", params: { item: { type: "agentMessage", id: "intro", phase: "commentary", text: "已核对数据" } } },
    asyncMessage("format"),
    { method: "item/completed", params: { item: { type: "agentMessage", id: "section", text: "第一段。\n" } } },
    { method: "item/agentMessage/delta", params: { itemId: "draft", delta: "未写完的第" } },
    { method: "error", params: { willRetry: true, error: { message: "stream lost" } } },
    { method: "error", params: { willRetry: true, error: { message: "stream lost" } } },
  ];
  const id = await call({ op: "chatSend", choice, input });
  const card = await waitQuestion(call, id);
  state.expectedSteer = "本轮问题的回答\n1. 短文\n2. 无";
  await call({ op: "chatAnswer", id, nonce: card.nonce, turnId: card.turnId,
    answers: [{ option: 1 }, { text: "无" }] });
  const turn = await end(id);
  assert.equal(turn.status, "已完成", turn.error);
  assert.equal(turn.reply, "第一段。\n接收完成");
  assert.deepEqual(turn.activity, ["已核对数据", "选哪种格式？\n你的回答 · 短文\n还有哪些要求？\n你的回答 · 无"]);
  assert.doesNotMatch(JSON.stringify(db.chatTurns(id)), /未写完|stream lost/);
  assert.equal(messages.filter(m => m.method === "turn/start").length, 1);
  assert.equal(messages.filter(m => m.method === "turn/steer").length, 1);
});

test("对话交互 · 正文重连复用编号可重新流出，静默换号以实际完成的正文为准", async (t) => {
  const { call, state, choice, end } = await accountBindingFixture(t);
  state.imageOnly = true; // 由用例自行发出全部正文，替身不追加默认消息。
  state.events = [
    { method: "item/agentMessage/delta", params: { itemId: "draft", delta: "临时草稿" } },
    { method: "error", params: { willRetry: true, error: { message: "interrupted" } } },
    { method: "item/agentMessage/delta", params: { itemId: "draft", delta: "第" } },
    { method: "item/completed", params: { item: { type: "agentMessage", id: "draft", text: "第一条。" } } },
    { method: "item/agentMessage/delta", params: { itemId: "lost", delta: "第二条半" } },
    { method: "item/completed", params: { item: { type: "agentMessage", id: "last", phase: "final_answer", text: "第二条。" } } },
  ];
  const turn = await end(await call({ op: "chatSend", choice, input }));
  assert.equal(turn.status, "已完成", turn.error);
  assert.equal(turn.reply, "第一条。第二条。");
});

test("对话交互 · 仅增量的旧版正文与其他轮的重试不相互影响", async (t) => {
  const { call, state, choice, end } = await accountBindingFixture(t);
  state.imageOnly = true;
  state.events = [
    { method: "item/agentMessage/delta", params: { itemId: "legacy", delta: "旧版" } },
    { method: "error", params: { turnId: "other", willRetry: true } },
    { method: "item/agentMessage/delta", params: { itemId: "legacy", delta: "正文" } },
  ];
  const turn = await end(await call({ op: "chatSend", choice, input }));
  assert.equal(turn.status, "已完成", turn.error);
  assert.equal(turn.reply, "旧版正文");
});

test("对话交互 · 旧协议最后一段只发增量仍保留，重连失败不误报完成", async (t) => {
  const { call, state, choice, end } = await accountBindingFixture(t);
  state.imageOnly = true;
  state.events = [
    { method: "item/completed", params: { item: { type: "agentMessage", id: "one", text: "结论。" } } },
    { method: "item/agentMessage/delta", params: { itemId: "two", delta: "补充说明" } },
  ];
  const turn = await end(await call({ op: "chatSend", choice, input }));
  assert.equal(turn.reply, "结论。补充说明");
  state.events.push(
    { method: "error", params: { willRetry: true, error: { message: "stream lost" } } },
    { method: "error", params: { willRetry: false, error: { message: "service_unavailable" } } },
  );
  const failed = await end(await call({ op: "chatSend", choice, input }));
  assert.equal(failed.status, "失败");
  assert.equal(failed.reply, "结论。补充说明");
});

test("对话交互 · 已发过公开说明的条目在结束帧才标成异步问题，移除旧行且保留其他进度", async (t) => {
  const { call, state, choice, end } = await accountBindingFixture(t);
  state.events = [
    { method: "item/started", params: { item: { type: "agentMessage", id: "later", phase: "commentary" } } },
    { method: "item/agentMessage/delta", params: { itemId: "later", delta: "临时问题回显" } },
    asyncMessage("other", { questions: null, text: "保留独立进度" }),
    asyncMessage("later"),
  ];
  const id = await call({ op: "chatSend", choice, input });
  const turn = await end(id);
  assert.equal(turn.reply, "本机回复");
  assert.equal(turn.awaitingReply?.length, 1);
  assert.deepEqual(turn.activity, ["保留独立进度"]);
});

test("对话交互 · 未回答的问题自然结束后保留选项，暂停排队且不预测或重新提交", async (t) => {
  const { call, state, messages, choice, end, db } =
    await accountBindingFixture(t);
  state.hold = true;
  state.events = [
    { ...asyncMessage("early"), method: "item/started" },
    {
      method: "item/agentMessage/delta",
      params: { itemId: "early", delta: "题面增量" },
    },
    {
      method: "item/completed",
      params: { item: { id: "early", type: "agentMessage", text: "题面增量" } },
    },
    {
      method: "thread/prediction/updated",
      params: { result: { type: "completed", text: "同意推荐方案" } },
    },
  ];
  const id = await call({ op: "chatSend", choice, input, suggest: true });
  const { nonce, turnId } = await waitQuestion(call, id);
  await call({
    op: "chatSend",
    choice,
    id,
    queueAfter: turnId,
    input: { text: "另外的任务", files: [] },
  });
  const page = await call({ op:"chatRead", id, page:{} });
  assert.equal(page.questions?.[0].nonce,nonce);
  assert.equal(page.turns.at(-1)?.id,turnId);
  assert.equal(page.queue?.items[0].text,"另外的任务");
  assert.ok(state.finishTurn);
  state.finishTurn();
  const turn = await end(id);
  assert.equal(turn.status, "已完成", turn.error);
  assert.match(
    turn.reply,
    /选哪种格式？\n- 表格（推荐）\n- 短文\n\n还有哪些要求？/,
  );
  assert.equal(turn.awaitingReply?.[0][0].options[1].label, "短文");
  assert.equal(turn.activity?.some(row => row.includes("选哪种格式")), false);
  assert.equal(turn.prediction, undefined);
  assert.equal(followUp(turn), undefined);
  assert.doesNotMatch(
    JSON.stringify(db.chatTurns(id)),
    /nonce|题面增量|已跳过|未回答|同意推荐/,
  );
  const view = await call({ op: "chatRead", id });
  assert.equal(view.questions, undefined);
  assert.match(view.queue?.paused ?? "", /待确认/);
  assert.equal(view.queue?.items[0].text, "另外的任务");
  await assert.rejects(
    call({ op: "chatAnswer", id, nonce, turnId, answers: [] }),
  );
  assert.equal(messages.filter((m) => m.method === "turn/start").length, 1);
  assert.equal(
    messages.some((m) => m.method === "turn/steer"),
    false,
  );
});

test("对话交互 · 同轮已有正式结语时不重复题面，空题组普通回复和下一轮保持独立", async (t) => {
  const { call, state, messages, choice, end } = await accountBindingFixture(t);
  state.events = [asyncMessage("first")];
  const id = await call({ op: "chatSend", choice, input, suggest: true });
  const first = await end(id);
  assert.equal(first.reply, "本机回复");
  assert.equal(first.awaitingReply?.length, 1);
  assert.match(publicChatReply(first), /本机回复\n\n1. 选哪种格式？\n- 表格（推荐）\n- 短文\n\n2. 还有哪些要求？/);
  assert.equal(first.prediction, undefined);
  assert.doesNotMatch(
    JSON.stringify(first.activity ?? []),
    /选哪种格式|重复的题面/,
  );
  state.events = [
    asyncMessage("plain", {
      delivery: null,
      questions: [],
      text: "确认格式。",
    }),
  ];
  await call({
    op: "chatSend",
    choice,
    id,
    input: { text: "选择表格", files: [] },
  });
  const second = await end(id);
  assert.equal(second.reply, "确认格式。本机回复");
  assert.equal(second.awaitingReply, undefined);
  assert.equal(messages.filter((m) => m.method === "turn/start").length, 2);
});

test("对话交互 · 选择简短答复后仅重建公开选项，跨供应商显式交接且不携带过程", async (t) => {
  const { engine,call, state, choice, end, provider, seen, queue } = await accountBindingFixture(t);
  state.events = [
    asyncMessage("preparation", { questions: [], text: "本机私有进度" }),
    asyncMessage("format"),
  ];
  const id = await call({ op: "chatSend", choice, input });
  const first = await end(id);
  assert.equal(first.awaitingReply?.length, 1);
  const next = {
    op: "chatSend" as const, id, choice: await provider({ name: "其他供应商" }),
    input: { text: "1. 我选第 2 项。\n2. 面向同事", files: [] },
  };
  const count = seen.length;
  await assert.rejects(call(next));
  assert.equal(seen.length, count);
  queue.push(answer("完成短文"));
  await (await reviewedHandoff(engine,id,next.choice,next.input.text)).send();
  assert.equal((await end(id)).reply, "完成短文");
  const sent = JSON.stringify(seen.at(-1)?.body);
  assert.match(sent, /选哪种格式？.*表格（推荐）.*短文.*还有哪些要求？.*我选第 2 项/);
  assert.doesNotMatch(sent, /本机私有进度|重复的题面|nonce|chatAnswer/);
});

test("对话交互 · 异步问题不能把出错或主动停止的轮次改成正常交接", async (t) => {
  const { call, state, messages, choice, end } = await accountBindingFixture(t);
  state.events = [
    asyncMessage("failed-question"),
    { method: "error", params: { error: { message: "service_unavailable" }, willRetry: false } },
  ];
  const failedId = await call({ op: "chatSend", input, choice });
  const failed = await end(failedId);
  assert.equal(failed.status, "失败");
  assert.equal(failed.awaitingReply, undefined);
  assert.equal(failed.reply, "");
  assert.match(failed.activity?.[0] ?? "", /未回答/);
  state.hold = true;
  state.events = [asyncMessage("stopped-question")];
  const id = await call({ op: "chatSend", input, choice });
  const { turnId, nonce } = await waitQuestion(call, id);
  await call({ op: "chatStop", id, turnId });
  const stopped = await end(id);
  assert.equal(stopped.status, "已停止");
  assert.equal(stopped.awaitingReply, undefined);
  await assert.rejects(call({ op: "chatAnswer", id, turnId, nonce, answers: [] }));
  assert.equal(messages.some(m => m.method === "turn/steer"), false);
});

test("对话交互 · 跳过异步问题只告知未授权，不能选中推荐项或另发消息", async (t) => {
  const { call, state, messages, choice, end } = await accountBindingFixture(t);
  state.hold = true;
  state.events = [asyncMessage("skip")];
  state.expectedSteer = "已跳过本组问题，未选择或授权任何方案。";
  const id = await call({ op: "chatSend", choice, input });
  const { nonce, turnId } = await waitQuestion(call, id);
  await call({ op: "chatAnswer", id, nonce, turnId, answers: [] });
  const turn = await end(id);
  assert.match(turn.activity?.[0] ?? "", /已跳过/);
  assert.doesNotMatch(JSON.stringify(turn), /你的回答|推荐|Recommended/);
  assert.equal(messages.filter((m) => m.method === "turn/start").length, 1);
  assert.equal(messages.filter((m) => m.method === "turn/steer").length, 1);
});

test("对话交互 · 相同题面升级为原生请求时保留票据，断线结清未确认回答且迟到回执无效", async () => {
  const records: string[] = [],
    results: unknown[] = [],
    waits: boolean[] = [];
  const box = new ChatQuestions(
    "turn",
    (waiting) => waits.push(waiting),
    (_, text, pending) => {
      if (!pending) records.push(text);
    },
  );
  box.message("private", [{ title: "保密内容", isSecret: true }], () =>
    assert.fail(),
  );
  box.message("bad", [{ title: "不合法内容", options: [{}] }], () =>
    assert.fail(),
  );
  assert.equal(box.views().length, 0);
  assert.doesNotMatch(records.join(""), /保密内容|不合法内容/);
  const questions = [
    { title: sampleQuestions[0].question, options: ["表格", "短文"] },
  ];
  box.message("one", questions, () => assert.fail("原生请求不应再次引导"));
  const { nonce, turnId } = box.views()[0];
  box.receive(
    "request",
    {
      threadId: "thread",
      turnId: "native",
      itemId: "two",
      questions: [sampleQuestions[0]],
    },
    "thread",
    "native",
    (response) => results.push(response),
  );
  assert.equal(box.views().length, 1);
  assert.equal(box.views()[0].nonce, nonce);
  assert.equal(box.views()[0].blocking, true);
  const answer = {
    op: "chatAnswer" as const,
    id: "chat",
    turnId,
    nonce,
    answers: [{ option: 1 }],
  };
  await box.answer(answer);
  assert.deepEqual(results, [
    { answers: { "format-private": { answers: ["短文"] } } },
  ]);
  let ack: ((ok: boolean) => void) | undefined;
  box.message("three", questions, (_, done) => {
    ack = done;
  });
  const next = { ...answer, nonce: box.views()[0].nonce };
  const pending = box.answer(next);
  assert.ok(pending);
  assert.equal(box.views()[0].sending, true);
  assert.equal(waits.at(-1), false);
  assert.throws(() => box.answer(next), /正在发送/);
  box.close();
  await assert.rejects(pending, /未确认/);
  ack?.(true);
  assert.equal(records.filter((line) => line.includes("你的回答")).length, 1);
  assert.equal(box.views().length, 0);
});

test("对话交互 · 非阻塞提问可继续，选项和自由文本在原连接回答，不重复发送", async (t) => {
  const { call, state, messages, choice, end, db } =
    await accountBindingFixture(t);
  state.ask = { questions: sampleQuestions, isBlocking: false };
  const id = await call({ op: "chatSend", input, choice });
  const card = await waitQuestion(call, id);
  assert.equal(card.blocking, false);
  assert.doesNotMatch(
    JSON.stringify(card),
    /question-rpc|format-private|note-private/,
  );
  assert.equal((await call({ op: "chatList" })).pendingQuestions?.[id], 1);
  assert.equal((await call({ op: "chatRead", id })).steerReady, false);
  const submit = {
    op: "chatAnswer" as const,
    id,
    nonce: card.nonce,
    turnId: card.turnId,
    answers: [{ option: 1 }, { text: "  先写结论  " }],
  };
  for (const bad of [
    { id: randomUUID() },
    { nonce: randomUUID() },
    { turnId: randomUUID() },
    { answers: [{ option: 1 }] },
    { answers: [{ option: 10 }, { text: "说明" }] },
  ]) {
    await assert.rejects(call({ ...submit, ...bad }));
  }
  assert.deepEqual(state.answers, []);
  await call(submit);
  await assert.rejects(call(submit));
  const turn = await end(id);
  assert.equal(turn.status, "已完成", turn.error);
  assert.equal(turn.reply, "本机回复");
  assert.ok(turn.activity?.includes("仍可并行处理"));
  assert.match(turn.activity![0], /短文.*[\s\S]*先写结论/);
  assert.deepEqual(state.answers, [
    {
      answers: {
        "format-private": { answers: ["短文"] },
        "note-private": { answers: ["先写结论"] },
      },
    },
  ]);
  assert.equal(messages.filter((x) => x.method === "turn/start").length, 1);
  assert.equal((await call({ op: "chatList" })).pendingQuestions, undefined);
  assert.doesNotMatch(
    JSON.stringify(db.chatTurns(id)),
    /format-private|note-private|question-rpc|nonce/,
  );
  const start = messages.find((m) => m.method === "thread/start")!.params;
  assert.match(String(start.developerInstructions), /不要将沉默或跳过当成同意/);
  assert.deepEqual(start.config, {
    "features.default_mode_request_user_input": true,
  });
});

test("对话交互 · 阻塞问题跳过不接受默认选项，停止和失效后不能答复", async (t) => {
  const { call, state, choice, end } = await accountBindingFixture(t);
  state.ask = { questions: sampleQuestions, isBlocking: true };
  for (const stop of [false, true]) {
    const id = await call({ op: "chatSend", input, choice });
    const { nonce, turnId, blocking } = await waitQuestion(call, id);
    assert.equal(blocking, true);
    const submit = {
      op: "chatAnswer" as const,
      id,
      nonce,
      turnId,
      answers: [],
    };
    if (stop) await call({ op: "chatStop", id, turnId });
    else await call(submit);
    assert.equal((await end(id)).status, stop ? "已停止" : "已完成");
    await assert.rejects(call(submit));
  }
  assert.deepEqual(state.answers, [{ answers: {} }]);
});

test("对话交互 · 乱序撤回、多个请求、敏感问题和错误归属不能串轮", () => {
  const logs: string[] = [],
    results: unknown[] = [],
    waits: boolean[] = [];
  const box = new ChatQuestions(
    "turn",
    (v) => waits.push(v),
    (_, text) => logs.push(text),
  );
  const data = {
    threadId: "thread",
    turnId: "native",
    itemId: "x",
    questions: sampleQuestions,
  };
  /** 模拟同一条连接上的反向请求，并按到达顺序收集回执。 */
  const post = (id: string, extra: object) =>
    box.receive(id, { ...data, ...extra }, "thread", "native", (v) =>
      results.push(v),
    );
  assert.throws(() => post("1", { threadId: "other" }));
  assert.throws(() => post("1", { turnId: "other" }));
  post("1", { isBlocking: false });
  post("2", { itemId: "y", isBlocking: true });
  assert.equal(box.views()[0].blocking, true);
  assert.throws(() => post("2", { itemId: "z" }));
  assert.equal(box.resolve("unrelated"), false);
  assert.equal(box.resolve("2"), true);
  assert.equal(logs.at(-1), "");
  post("secret", {
    itemId: "zz",
    questions: [
      { ...sampleQuestions[0], question: "不应进入历史", isSecret: true },
    ],
  });
  assert.doesNotMatch(logs.join(""), /不应进入历史/);
  assert.deepEqual(results, [{ answers: {} }]);
  box.close();
  assert.deepEqual(waits, [true, true, true, false]);
  assert.deepEqual(box.views(), []);
});

test("对话交互 · 服务持续工作可超过五分钟，等待答复暂停，审批仍按期失效", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const idle = new ChatIdle();
  t.mock.timers.tick(250000);
  idle.touch();
  t.mock.timers.tick(250000);
  assert.equal(idle.signal.aborted, false);
  idle.wait(true);
  t.mock.timers.tick(700000);
  assert.equal(idle.signal.aborted, false);
  idle.wait(false);
  t.mock.timers.tick(299999);
  assert.equal(idle.signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(idle.signal.aborted, true);
  idle.close();
  const reviewing = new ChatIdle();
  reviewing.approval(reviewing.deadline);
  t.mock.timers.tick(270000);
  reviewing.touch();
  reviewing.wait(true);
  t.mock.timers.tick(30000);
  assert.equal(reviewing.signal.aborted, true);
  assert.equal(reviewing.expiredApproval, true);
  reviewing.close();
});

test("对话交互 · 独立工具失败不终止流，最终回执内的整轮失败和截断不能计为完成", async (t) => {
  const { call, provider, end, queue } = fixture(t);
  const choice = await provider({ protocol: "responses" });
  const fail = {
    type: "response.mcp_call.failed",
    item_id: "one",
    error: { message: "Tool timeout", code: "tool_timeout" },
  };
  const data = { type: "response.output_text.delta", delta: "部分结论" };
  queue.push(
    stream(
      fail,
      { type: "response.web_search_call.failed", item_id: "two" },
      data,
      {
        type: "response.completed",
        response: {
          status: "completed",
          output: [
            { type: "mcp_call", id: "one", status: "failed" },
            {
              type: "web_search_call",
              id: "two",
              status: "failed",
              action: { type: "search", query: "版本记录" },
              error: {
                code: "rate_limit_exceeded",
                message: "Too many requests",
              },
            },
          ],
        },
      },
    ),
  );
  const id = await call({ op: "chatSend", input, choice });
  const done = await end(id);
  assert.equal(done.status, "已完成");
  assert.equal(done.reply, "部分结论");
  assert.equal(done.stats?.toolCalls, 2);
  assert.match(done.operations![0].error!, /tool_timeout/);
  assert.match(done.operations![1].error!, /rate_limit_exceeded/);
  assert.match(done.activity![1], /版本记录/);
  queue.push(
    Response.json({ status: "cancelled", output_text: "取消时的部分结论" }),
  );
  const cancelled = await end(await call({ op: "chatSend", input, choice }));
  assert.equal(cancelled.status, "失败");
  assert.match(cancelled.error!, /未完整/);
  for (const response of [
    {
      status: "failed",
      error: { message: "service unavailable", code: "server_error" },
    },
    { status: "incomplete" },
    { status: "cancelled" },
  ]) {
    queue.push(stream(data, { type: "response.completed", response }));
    const turn = await end(await call({ op: "chatSend", input, choice }));
    assert.equal(turn.status, "失败");
    assert.equal(turn.reply, "部分结论");
    assert.match(turn.error!, response.error ? /server_error/ : /未完整/);
  }
});

test("对话交互 · HTTP 流式进度延长活动期，非公开增量只续期不显示", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10000 });
  const { call, provider, end, queue } = fixture(t);
  const choice = await provider({ protocol: "responses" });
  let out!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    /** 由下方测试按模拟时间逐帧推送响应。 */
    start(controller) {
      out = controller;
    },
  });
  queue.push(
    new Response(stream, { headers: { "content-type": "text/event-stream" } }),
  );
  const id = await call({ op: "chatSend", choice, input });
  await tick();
  /** 让引擎读完一帧后再推进测试时钟。 */
  async function emit(data: object) {
    out.enqueue(Buffer.from("data: " + JSON.stringify(data) + "\n\n"));
    await tick();
  }
  t.mock.timers.tick(240000);
  await emit({ type: "response.reasoning_text.delta", delta: "不可见内容" });
  t.mock.timers.tick(240000);
  await emit({ type: "response.output_text.delta", delta: "继续作答" });
  await emit({ type: "response.completed" });
  const turn = await end(id);
  assert.equal(turn.status, "已完成", turn.error);
  assert.equal(turn.reply, "继续作答");
  assert.doesNotMatch(JSON.stringify(turn), /不可见内容/);
});

test("对话交互 · 未知心跳和页面轮询不延长等待，超时后保留已收到的正文", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10000 });
  const { call, provider, end, queue } = fixture(t);
  const choice = await provider({ protocol: "responses" });
  let out!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    /** 由测试控制流式响应的送达时间和关闭顺序。 */
    start(controller) {
      out = controller;
    },
  });
  queue.push(
    new Response(body, { headers: { "content-type": "text/event-stream" } }),
  );
  const id = await call({ op: "chatSend", choice, input });
  out.enqueue(
    Buffer.from(
      'data: {"type":"response.output_text.delta","delta":"上半段"}\n\n',
    ),
  );
  await tick();
  t.mock.timers.tick(240000);
  out.enqueue(
    Buffer.from('data: {"type":"heartbeat.delta","delta":"keep-alive"}\n\n'),
  );
  await tick();
  const read = await call({ op: "chatRead", id });
  assert.equal(read.turns.at(-1)?.reply, "上半段");
  t.mock.timers.tick(60001);
  // 模拟网络层收到中断后关闭连接，迟来的结束事件不能将超时改为成功。
  out.enqueue(Buffer.from('data: {"type":"response.completed"}\n\n'));
  out.close();
  const turn = await end(id);
  assert.equal(turn.status, "失败");
  assert.equal(turn.reply, "上半段");
  assert.match(turn.error!, /连续 5 分钟未收到新进展/);
  assert.doesNotMatch(JSON.stringify(turn), /keep-alive/);
});

test("对话交互 · Codex 工具失败后有正式答复可续聊，错误跟随对应操作", async (t) => {
  const { call, state, choice, end, messages } = await accountBindingFixture(t);
  state.events = ["one", "two"].flatMap((id) => [
    {
      method: "rawResponseItem/completed",
      params: {
        item: {
          type: "custom_tool_call",
          name: "exec",
          input: "image_gen",
          call_id: id,
        },
      },
    },
    {
      method: "item/completed",
      params: { item: { type: "imageGeneration", id, status: "failed" } },
    },
    {
      method: "rawResponseItem/completed",
      params: {
        item: {
          type: "custom_tool_call_output",
          call_id: id,
          output: JSON.stringify({
            error: {
              type: "image_generation_user_error",
              code: "error_" + id,
              message: "Rejected " + id,
            },
          }),
        },
      },
    },
  ]);
  const id = await call({ op: "chatSend", input, choice });
  const turn = await end(id);
  assert.equal(turn.status, "已完成", turn.error);
  assert.equal(turn.reply, "本机回复");
  assert.match(turn.operations![0].error!, /error_one/);
  assert.match(turn.operations![1].error!, /error_two/);
  state.events = [];
  await call({ op: "chatSend", id, input, choice });
  assert.equal((await end(id)).status, "已完成");
  assert.equal(messages.filter((m) => m.method === "thread/resume").length, 1);
});

test("对话交互 · Responses 命令、搜索和生图失败保留答复，断流仍失败", async (t) => {
  const { call, provider, end, queue, seen } = fixture(t);
  const choice = await provider({ protocol: "responses" });
  const actions = [
    "code_interpreter_call",
    "web_search_call",
    "image_generation_call",
  ].map((type) => ({
    type: "response.output_item.done",
    item: {
      type,
      id: type,
      status: "failed",
      error: {
        message: "Rejected. Bearer do-not-copy",
        code: type + "_failure",
      },
      output: "private-output",
    },
  }));
  const text = { type: "response.output_text.delta", delta: "可行的后续选择" };
  queue.push(
    stream(...actions, text, { type: "response.completed" }),
    stream(...actions, text),
  );
  const id = await call({ op: "chatSend", input, choice });
  const turn = await end(id);
  assert.equal(turn.status, "已完成", turn.error);
  assert.equal(turn.reply, text.delta);
  assert.equal(Object.keys(turn.operations!).length, 3);
  for (const [i, x] of actions.entries())
    assert.match(
      turn.operations![i].error!,
      new RegExp(x.item.type + "_failure"),
    );
  assert.doesNotMatch(JSON.stringify(turn), /private-output|do-not-copy/);
  await call({ op: "chatSend", id, input, choice });
  assert.equal((await end(id)).status, "失败");
  assert.doesNotMatch(JSON.stringify(seen[1].body), /Rejected|private-output/);
});

test("对话原生错误 · 生图失败等同轮回执，原线程可以手动重试", async (t) => {
  const { call, end, state, messages, choice } = await accountBindingFixture(t);
  const send = { op: "chatSend" as const, choice, input };
  const error = {
    type: "image_generation_user_error",
    message: "Output blocked.",
    code: "moderation_blocked",
  };
  const output = [
    {
      type: "input_text",
      text: "HTTP 400: Body(" + JSON.stringify(JSON.stringify({ error })) + ")",
    },
  ];
  const method = "rawResponseItem/completed";
  state.events = [
    {
      method,
      params: {
        item: {
          type: "custom_tool_call",
          name: "exec",
          input: "image_gen",
          call_id: "draw",
        },
      },
    },
    {
      method: "item/completed",
      params: {
        item: {
          type: "imageGeneration",
          id: "picture",
          status: "failed",
          failure: null,
        },
      },
    },
    {
      method,
      params: {
        item: { type: "custom_tool_call_output", call_id: "draw", output },
      },
    },
  ];
  state.imageOnly = true;
  const id = await call(send);
  const failed = await end(id);
  assert.equal(failed.status, "失败");
  assert.equal(failed.error, "Output blocked. (moderation_blocked)");
  assert.equal(failed.imageError, undefined);
  assert.equal(failed.operations?.[0]?.state, "failed");
  assert.equal(messages.filter((m) => m.method === "turn/start").length, 1);
  state.events = [];
  state.imageOnly = false;
  await call({ ...send, id, retry: failed.id });
  const retry = await end(id);
  assert.equal(retry.status, "已完成", retry.error);
  assert.equal(messages.filter((m) => m.method === "thread/start").length, 1);
});

test("对话原生错误 · 两次生图失败立即可见，后续说明和第三次成图照常接收", async (t) => {
  const { provider, call, end } = fixture(t);
  const { state, messages } = mockCodex(t);
  const choice = await provider(local);
  const method = "rawResponseItem/completed";
  const error = {
    type: "image_generation_user_error",
    message: "Output blocked.",
    code: "moderation_blocked",
  };
  const output = [{ type: "input_text", text: JSON.stringify({ error }) }];
  const detail = "Output blocked. (moderation_blocked)";
  state.hold = true;
  for (const id of ["first", "second"]) {
    state.events.push(
      {
        method,
        params: {
          item: {
            type: "custom_tool_call",
            name: "exec",
            call_id: id,
            input: "image_gen",
          },
        },
      },
      {
        method: "item/completed",
        params: {
          item: {
            type: "imageGeneration",
            status: "failed",
            id,
            failure: null,
          },
        },
      },
      {
        method,
        params: {
          item: { type: "custom_tool_call_output", call_id: id, output },
        },
      },
    );
  }
  state.events.push(
    {
      method: "item/completed",
      params: {
        item: {
          type: "agentMessage",
          phase: "commentary",
          id: "update",
          text: "继续处理。",
        },
      },
    },
    {
      method: "item/started",
      params: {
        item: { type: "imageGeneration", status: "in_progress", id: "third" },
      },
    },
  );
  const id = await call({ op: "chatSend", input, choice });
  let delta = await call({ op: "chatProgress", id });
  for (let i = 0; i < 80 && !delta?.imageGeneration; i++) {
    await tick();
    delta = await call({ op: "chatProgress", id });
  }
  assert.equal(delta?.imageError, detail);
  assert.equal(delta.imageGeneration, true);
  assert.ok(delta.activity?.includes("继续处理。"));
  assert.equal(messages.filter((m) => m.method === "turn/interrupt").length, 0);
  await call({ op: "chatStop", id, turnId: delta.id });
  const stopped = await end(id);
  assert.equal(stopped.imageError, detail);
  state.hold = false;
  state.events.push({
    method: "item/completed",
    params: {
      item: {
        type: "imageGeneration",
        status: "completed",
        id: "third",
        result: sampleBitmap,
      },
    },
  });
  const success = await end(await call({ op: "chatSend", input, choice }));
  assert.equal(success.status, "已完成", success.error);
  assert.equal(success.generatedImages?.length, 1);
  assert.equal(success.imageError, detail);
  assert.ok(success.reply);
});

test("对话原生错误 · 旧记录按原账号补显错误，不回写聊天或读取换绑目录", async (t) => {
  const { call, end, db, state, choice, a } = await accountBindingFixture(t);
  state.imageOnly = true;
  state.events = [
    {
      method: "item/completed",
      params: {
        item: {
          type: "imageGeneration",
          id: "picture",
          status: "failed",
          failure: null,
        },
      },
    },
  ];
  const id = await call({ op: "chatSend", choice, input });
  const turn = await end(id);
  assert.equal(turn.error, "Codex 生图未完成");
  const original = "Codex 生图未完成，请检查图片额度和提示词";
  db.putChatTurn(id, { ...turn, error: original });
  const binding = db.nativeBinding(id, turn.id);
  const threadId = "01941f29-7c00-7000-8000-000000000001";
  const attempt = randomUUID();
  const day = join(a.root, "sessions", "2025", "01", "01");
  fs.mkdirSync(day, { recursive: true });
  fs.writeFileSync(
    join(day, "rollout-2025-01-01T00-00-00-" + threadId + ".jsonl"),
    [
      { type: "session_meta", payload: { id: threadId } },
      {
        type: "event_msg",
        payload: { type: "task_started", turn_id: attempt },
      },
      {
        type: "event_msg",
        payload: {
          type: "item_completed",
          thread_id: threadId,
          turn_id: attempt,
          item: {
            kind: "image_gen.generation",
            status: "failed",
            failure: { message: "Output blocked." },
          },
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n"),
  );
  const saved = {
    ...binding,
    threadId,
    pending: { ...binding.pending!, attempt },
  };
  db.putNativeBinding(id, turn.id, saved);
  assert.equal(
    (await call({ op: "chatRead", id })).turns[0].error,
    "Output blocked.",
  );
  assert.equal(db.chatTurns(id)[0].error, original);
  db.putNativeBinding(id, turn.id, { ...saved, homeKey: randomUUID() });
  assert.equal(
    (await call({ op: "chatRead", id })).turns[0].error,
    "Codex 生图未完成",
  );
  db.putNativeBinding(id, turn.id, saved);
  db.putChatTurn(id, {
    ...turn,
    error: undefined,
    status: "已停止",
    generatedImages: [sampleUrl],
  });
  const stopped = (await call({ op: "chatRead", id })).turns[0];
  assert.equal(stopped.status, "已停止");
  assert.equal(stopped.error, undefined);
  assert.equal(stopped.imageError, "Output blocked.");
  assert.deepEqual(stopped.generatedImages, [sampleUrl]);
  assert.equal(db.chatTurns(id)[0].imageError, undefined);
});

test("对话原生错误 · Codex 和 HTTP 只显示脱敏消息与错误码", async (t) => {
  const { call, end, queue, provider } = fixture(t);
  const { state } = mockCodex(t);
  const error = {
    message: "Model unavailable. Bearer private-token",
    code: "model_offline",
    details: "私有调试信息",
  };
  state.events = [{ method: "error", params: { error, willRetry: false } }];
  const codex = await provider(local);
  const native = await end(
    await call({ op: "chatSend", choice: codex, input }),
  );
  assert.equal(native.error, "Model unavailable. [已隐藏] (model_offline)");
  const choice = await provider({ name: "HTTP", protocol: "responses" });
  queue.push(
    Response.json({ error }, { status: 400 }),
    stream({ type: "response.failed", response: { error } }),
    stream({
      type: "response.output_item.done",
      item: {
        type: "image_generation_call",
        id: "picture",
        status: "failed",
        error,
      },
    }),
  );
  for (const prefix of ["HTTP 400 · ", "", ""]) {
    const result = await end(await call({ op: "chatSend", choice, input }));
    assert.equal(result.error, prefix + native.error);
  }
});

test("对话接口冲突只在原会话手动重试，三种协议都不重发", async t => {
  const { call, provider, queue, end, seen, db } = fixture(t);
  for (const protocol of ["chat", "responses", "messages"] as const) {
    const choice = await provider({ name: protocol, protocol });
    const send = { op: "chatSend" as const, choice, input };
    const before = seen.length;
    queue.push(new Response("private", { status: 409 }), protocol === "chat" ? answer() :
      protocol === "responses" ? stream({ type:"response.output_text.delta", delta:"答复" }, { type:"response.completed" }) :
      stream({ type:"content_block_delta", delta:{ type:"text_delta", text:"答复" } }, { type:"message_stop" }));
    const id = await call(send);
    const failed = await end(id);
    assert.match(failed.error!, /冲突/);
    assert.doesNotMatch(failed.error!, /private/);
    assert.equal(seen.length, before + 1);
    assert.equal(await call({ ...send, id, retry: failed.id }), id);
    assert.equal((await end(id)).status, "已完成");
    assert.equal(db.chatTurns(id).length, 1);
    assert.equal(seen.length, before + 2);
  }
});

// 用单像素位图模拟真实协议字段，不连接外部服务。
const sampleBitmap =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const sampleUrl = "data:image/png;base64," + sampleBitmap;

test("对话图片 在整轮结束前按条目展示成图、合并重复回执，停止只丢弃占位", async (t) => {
  const { provider, call, end, db } = fixture(t);
  const { state, messages } = mockCodex(t);
  const choice = await provider(local);
  state.hold = true;
  state.imageData = sampleBitmap;
  const item = {
    type: "imageGeneration",
    status: "completed",
    id: "a",
    result: sampleBitmap,
  };
  const raw = {
    method: "rawResponseItem/completed",
    params: { item: { ...item, type: "image_generation_call" } },
  };
  state.events = [
    {
      method: "item/started",
      params: { item: { type: item.type, id: "b", status: "in_progress" } },
    },
    raw,
    raw,
    { method: "item/completed", params: { item } },
    {
      method: "item/completed",
      params: { item: { ...item, id: "c", result: "", fileId: "ref" } },
    },
    {
      method: "item/agentMessage/delta",
      params: { itemId: "msg", delta: "仍在继续" },
    },
  ];
  const id = await call({ op: "chatSend", choice, input });
  let delta = await call({ op: "chatProgress", id });
  for (let i = 0; i < 80 && delta?.generatedImages?.length !== 2; i++) {
    await tick();
    delta = await call({ op: "chatProgress", id });
  }
  assert.equal(
    messages.find((m) => m.method === "thread/start")?.params
      .experimentalRawEvents,
    true,
  );
  assert.deepEqual(delta?.generatedImages, [sampleUrl, sampleUrl]);
  assert.equal(delta?.reply, "仍在继续");
  assert.deepEqual(delta?.imageSlots, [null, 0, 1]);
  assert.equal(delta?.imageTimings?.[0]?.historical, false);
  assert.deepEqual(delta?.imageTimings?.slice(1), [null, null]);
  assert.ok(delta?.imageRevision);
  const knownImages = { turnId: delta.id, revision: delta.imageRevision };
  const same = await call({ op: "chatProgress", id, knownImages });
  assert.equal(same?.generatedImages, undefined);
  assert.equal(same?.imageSlots, undefined);
  assert.equal(same?.imageTimings, undefined);
  assert.deepEqual(
    (
      await call({
        op: "chatProgress",
        id,
        knownImages: { ...knownImages, turnId: randomUUID() },
      })
    )?.generatedImages,
    delta.generatedImages,
  );
  assert.equal(db.chatTurns(id)[0].generatedImages, undefined);
  await call({ op: "chatStop", id, turnId: delta.id });
  const turn = await end(id);
  assert.equal(turn.status, "已停止");
  assert.deepEqual(turn.generatedImages, delta.generatedImages);
  assert.equal(turn.imageSlots, undefined);
  assert.equal(turn.imageRevision, undefined);
  assert.equal(
    messages.filter((m) => m.method === "thread/images/read").length,
    1,
  );
});

test("对话图片 本机仅发原始成图回执时可完成，无开始事件不补造占位", async (t) => {
  const { provider, call, end } = fixture(t);
  const { state } = mockCodex(t);
  const choice = await provider(local);
  state.imageOnly = true;
  const method = "rawResponseItem/completed";
  const item = {
    type: "image_generation_call",
    id: "picture",
    status: "completed",
    result: sampleBitmap,
  };
  state.events = [
    { method, params: { turnId: "old", item: { ...item, id: "other" } } },
    { method, params: { item: { ...item, id: "failed", status: "failed" } } },
    { method, params: { item } },
  ];
  const turn = await end(await call({ op: "chatSend", choice, input }));
  assert.equal(turn.status, "已完成");
  assert.deepEqual(turn.generatedImages, [sampleUrl]);
  assert.equal(turn.imageSlots, undefined);
  assert.equal(turn.stats?.toolCalls, 1);
});

test("对话图片 过程截图随本轮保存和分支，重启可读，不进入导出或下轮请求", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "orbit-previews-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "orbit.sqlite");
  const { provider, call, end, db, engine } = fixture(t, file);
  const { state, messages } = mockCodex(t);
  const choice = await provider(local);
  const method = "rawResponseItem/completed";
  const item = {
    type: "function_call_output",
    call_id: "view",
    output: [
      { type: "input_image", image_url: sampleUrl },
      { type: "input_image", image_url: "https://example.invalid/private.png" },
      { type: "input_image", image_url: "file:///private/path.png" },
      {
        type: "input_image",
        image_url: "data:image/jpeg;base64," + sampleBitmap,
      },
      { type: "input_text", text: "不应出现" },
    ],
  };
  const dynamic = {
    type: "dynamicToolCall",
    id: "second",
    success: true,
    contentItems: [{ type: "inputImage", imageUrl: sampleUrl }],
  };
  state.events = [
    { method, params: { item: { ...item, call_id: "unknown" } } },
    {
      method: "item/completed",
      params: {
        item: { type: "imageView", id: "view", path: "/private/path.png" },
      },
    },
    { method, params: { item } },
    { method, params: { item } },
    {
      method: "item/completed",
      params: { turnId: "old", item: { ...dynamic, id: "wrong" } },
    },
    {
      method: "item/completed",
      params: { item: { ...dynamic, id: "failure", success: false } },
    },
    { method: "item/completed", params: { item: dynamic } },
    {
      method,
      params: {
        item: { type: "custom_tool_call", name: "preview", call_id: "third" },
      },
    },
    {
      method,
      params: {
        item: { ...item, type: "custom_tool_call_output", call_id: "third" },
      },
    },
  ];
  const id = await call({ op: "chatSend", choice, input });
  const turn = await end(id);
  assert.equal(turn.status, "已完成");
  assert.deepEqual(turn.activityImages, [sampleUrl]);
  assert.deepEqual(
    Object.values(turn.operations!).map((op) => op.previewIndexes),
    [[0], [0], [0]],
  );
  assert.equal(turn.generatedImages, undefined);
  assert.doesNotMatch(JSON.stringify(turn), /private|example.invalid|不应出现/);
  assert.deepEqual(db.chatTurns(id)[0].activityImages, [sampleUrl]);
  const branch = await call({
    op: "chatFork",
    id,
    turnId: turn.id,
    before: false,
  });
  engine.close();
  const next = fixture(t, file);
  for (const thread of [id, branch]) {
    const [stored] = (await next.call({ op: "chatRead", id: thread })).turns;
    assert.deepEqual(stored.activityImages, [sampleUrl]);
    assert.deepEqual(stored.operations, turn.operations);
  }
  assert.doesNotMatch(
    JSON.stringify(capturePortable(next.db, ["chat", "files"], "1.0.0", 1)),
    /iVBOR/,
  );
  state.events = [];
  await next.call({ op: "chatSend", choice, input, id });
  assert.equal((await next.end(id)).status, "已完成");
  assert.doesNotMatch(JSON.stringify(messages), /iVBOR/);
  const http = await next.provider({ name: "独立网关" });
  next.queue.push(answer());
  await (await reviewedHandoff(next.engine,id,http,input.text)).send();
  assert.equal((await next.end(id)).status, "已完成");
  assert.doesNotMatch(JSON.stringify(next.seen[0].body), /iVBOR/);
  await next.call({ op: "chatDelete", id: branch });
  assert.deepEqual(next.db.chatTurns(branch), []);
  assert.deepEqual(next.db.chatTurns(id)[0].activityImages, [sampleUrl]);
});

test("对话图片 原生成图和工具回显不论到达顺序只展示一次，保留独立的过程截图", async (t) => {
  const { provider, call, end, db } = fixture(t);
  const { state } = mockCodex(t);
  const choice = await provider(local);
  const other = "data:image/jpeg;base64,/9j/2Q==";
  const draw = {
    method: "item/completed",
    params: {
      item: {
        type: "imageGeneration",
        id: "draw",
        status: "completed",
        result: sampleBitmap,
      },
    },
  };
  // 真实 CLI 分别用生图条目和 exec 的返回图片报告同一张成图，二者编号不同。
  function echo(call_id: string, ...images: string[]) {
    const method = "rawResponseItem/completed";
    const output = images.map((image_url) => ({
      type: "input_image",
      image_url,
    }));
    return [
      {
        method,
        params: { item: { type: "custom_tool_call", name: "exec", call_id } },
      },
      {
        method,
        params: { item: { type: "custom_tool_call_output", call_id, output } },
      },
    ];
  }
  for (const early of [false, true]) {
    const outputs = [
      ...echo("copy", sampleUrl),
      ...echo("mixed", sampleUrl, other),
    ];
    state.events = early ? [...outputs, draw] : [draw, ...outputs];
    const id = await call({ op: "chatSend", choice, input });
    const turn = await end(id);
    assert.equal(turn.status, "已完成");
    assert.deepEqual(turn.generatedImages, [sampleUrl]);
    assert.deepEqual(turn.activityImages, [other]);
    const ops = Object.values(turn.operations!);
    assert.deepEqual(
      ops.map((op) => op.kind),
      early ? ["view", "draw"] : ["draw", "view"],
    );
    assert.deepEqual(ops.find((op) => op.kind === "view")?.previewIndexes, [0]);
    assert.equal(turn.stats?.toolCalls, 1);
    assert.deepEqual(db.chatTurns(id)[0].activityImages, [other]);
  }
});

test("对话图片 成图回显不留下空查看行，也不误删有独立回执的同图查看", async (t) => {
  const { provider } = fixture(t);
  const turn: ChatTurn = {
    id: "turn",
    time: 1000,
    choice: await provider(local),
    providerName: "模拟",
    reply: "",
    input,
    status: "生成中",
  };
  const updates = new ChatUpdates(turn, () => {});
  updates.imageStep("first", true);
  updates.preview("echo", [sampleUrl]);
  updates.imageStep("first", false, false, sampleUrl);
  assert.equal(turn.activityImages, undefined);
  assert.deepEqual(turn.activity, ["已生成图片"]);
  const revision = turn.imageRevision;
  updates.preview("late", [sampleUrl]);
  assert.equal(turn.imageRevision, revision);
  updates.operation("view", "real", false, { path: "test.png" });
  updates.preview("real", [sampleUrl]);
  updates.imageStep("second", false, false, sampleUrl);
  assert.deepEqual(turn.activityImages, [sampleUrl]);
  assert.deepEqual(turn.operations?.[1].previewIndexes, [0]);
  assert.deepEqual(turn.generatedImages, [sampleUrl, sampleUrl]);
  assert.equal(updates.finishStats(1000).toolCalls, 3);
});

test("对话图片 Responses 只返回图片时以真实成图完成，忽略重复定稿和迟到的预览", async (t) => {
  const { provider, call, queue, end } = fixture(t);
  const choice = await provider({ protocol: "responses" });
  const item = {
    type: "image_generation_call",
    id: "one",
    result: sampleBitmap,
    status: "completed",
  };
  queue.push(
    stream(
      {
        type: "response.output_item.added",
        item: { type: item.type, id: item.id },
      },
      { type: "response.image_generation_call.in_progress", item_id: item.id },
      { type: "response.output_item.done", item },
      {
        type: "response.image_generation_call.partial_image",
        item_id: item.id,
        partial_image_index: 0,
        partial_image_b64: sampleBitmap,
      },
      { type: "response.completed", response: { output: [item] } },
    ),
  );
  const turn = await end(await call({ op: "chatSend", choice, input }));
  assert.equal(turn.status, "已完成");
  assert.deepEqual(turn.generatedImages, [sampleUrl]);
  assert.equal(turn.imageSlots, undefined);
  queue.push(
    stream(
      {
        type: "response.output_item.added",
        item: { type: item.type, id: item.id },
      },
      { type: "response.output_item.done", item: { ...item, result: null } },
      { type: "response.completed", response: { output: [item] } },
    ),
  );
  assert.deepEqual(
    (await end(await call({ op: "chatSend", choice, input }))).generatedImages,
    [sampleUrl],
  );
});

test("对话图片 仅有中间帧时不存为成图，终态清除预览", async (t) => {
  const { provider, call, queue, end, db } = fixture(t);
  const choice = await provider({ protocol: "responses" });
  queue.push(
    stream(
      {
        type: "response.image_generation_call.partial_image",
        item_id: "draft",
        partial_image_index: 0,
        partial_image_b64: sampleBitmap,
      },
      {
        type: "response.completed",
        response: {
          output: [
            {
              id: "draft",
              type: "image_generation_call",
              status: "in_progress",
              result: sampleBitmap,
            },
          ],
        },
      },
    ),
  );
  const id = await call({ op: "chatSend", choice, input });
  const turn = await end(id);
  assert.equal(turn.status, "失败");
  assert.equal(turn.generatedImages, undefined);
  assert.equal(turn.imageSlots, undefined);
  assert.doesNotMatch(JSON.stringify(db.chatTurns(id)), /iVBOR/);
});

test("对话执行阶段 · 后补标记的进度保留首条消息计时，正文另计", async (t) => {
  const { provider } = fixture(t);
  const choice = await provider(local);
  let now = 1000;
  const turn: ChatTurn = {
    id: "turn", time: now, choice, providerName: "模拟", input, reply: "", status: "生成中",
  };
  const updates = new ChatUpdates(turn, () => {}, undefined, undefined, undefined, () => now);
  now += 1000;
  updates.firstMessage();
  updates.stage("生成回复");
  updates.firstText();
  updates.replaceReply("");
  assert.equal(turn.progress?.firstTextMs, undefined);
  assert.equal(updates.finishStats(now - turn.time).firstTextMs, undefined);
  now += 2000;
  updates.firstMessage();
  updates.firstText();
  const stats = updates.finishStats(now - turn.time);
  assert.equal(stats.firstMessageMs, 1000);
  assert.equal(stats.firstTextMs, 3000);
});

test("对话执行阶段 · 连接与上下文按实际顺序计时，停止只截断当前阶段", async (t) => {
  const { provider } = fixture(t);
  const choice = await provider(local);
  for (const first of ["连接服务", "准备上下文"] as const) {
    let now = 1000;
    const turn: ChatTurn = {
      id: "turn", time: now, choice, providerName: "模拟", input, reply: "", status: "生成中",
    };
    const updates = new ChatUpdates(turn, () => {}, undefined, undefined, undefined, () => now);
    updates.stage(first);
    now += 25;
    updates.stage(first);
    const partial = updates.finishStats(now - turn.time);
    now += 50;
    updates.stage(first === "连接服务" ? "准备上下文" : "连接服务");
    now += 200;
    updates.stage("等待响应");
    now += 3000;
    updates.step("message:1", "先核对资料。");
    const final = updates.finishStats(now - turn.time);
    assert.equal(partial.connectionMs, first === "连接服务" ? 25 : undefined);
    assert.equal(partial.contextPrepMs, first === "准备上下文" ? 25 : undefined);
    assert.equal(final.connectionMs, first === "连接服务" ? 75 : 200);
    assert.equal(final.contextPrepMs, first === "准备上下文" ? 75 : 200);
    assert.equal(final.firstTextMs, undefined);
  }
});

test("对话执行阶段 · Codex 无摘要时仍记录已确认步骤，停止不补造响应", async (t) => {
  const { provider, call, end } = fixture(t);
  const { state } = mockCodex(t);
  const choice = await provider(local);
  state.hold = true;
  const id = await call({ op: "chatSend", choice, input });
  let delta = await call({ op: "chatProgress", id });
  for (let i = 0; i < 80 && delta?.progress?.stage !== "等待响应"; i++) {
    await tick();
    delta = await call({ op: "chatProgress", id });
  }
  assert.equal(delta?.progress?.stage, "等待响应");
  assert.deepEqual(delta.progress.completed, ["连接服务", "准备上下文"]);
  assert.equal(delta.progress.reasoningMs, 0);
  assert.equal(delta.reply, "");
  assert.equal(delta.activity, undefined);
  assert.equal(delta.operations, undefined);
  await call({ op: "chatStop", id, turnId: delta.id });
  const stopped = await end(id);
  assert.deepEqual(stopped.progress, delta.progress);
  assert.equal(stopped.stats?.toolCalls, 0);
  assert.equal(typeof stopped.stats.connectionMs, "number");
  assert.equal(typeof stopped.stats.contextPrepMs, "number");
});

test("对话执行阶段 · 多张并行生图不重复计时，结束后继续保留公开说明", async (t) => {
  const { provider } = fixture(t);
  let now = 1000;
  const turn: ChatTurn = {
    id: "turn", time: now, choice: await provider(local), providerName: "模拟",
    reply: "", input, status: "生成中",
  };
  const updates = new ChatUpdates(turn, () => {}, undefined, undefined, undefined, () => now);
  updates.stage("连接服务");
  updates.stage("准备上下文");
  updates.stage("等待响应");
  now += 9000;
  updates.step("message:1", "先准备图片。");
  assert.deepEqual(turn.progress?.completed, ["连接服务", "准备上下文", "等待响应"]);
  now += 1000;
  const started = now;
  updates.imageStep("a", true);
  now += 2000;
  updates.imageStep("b", true);
  updates.imageStep("a", false, true);
  assert.equal(turn.progress?.stage, "生成图片");
  assert.equal(turn.progress?.since, started);
  updates.imageStep("b", false, false, sampleUrl);
  assert.equal(turn.progress?.stage, "等待响应");
  assert.equal(turn.progress?.since, now);
  assert.equal(turn.activity?.[0], "先准备图片。");
  assert.deepEqual(turn.progress?.completed, ["连接服务", "准备上下文", "等待响应"]);
  assert.equal(updates.finishStats(now - turn.time).toolCalls, 2);
});

test("生图估算逐张冻结中位数，预览、失败和无开始回执不污染样本", async t => {
  const { provider } = fixture(t);
  let now = 1000;
  const turn: ChatTurn = {
    id: "turn", time: now, choice: await provider(local), providerName: "模拟",
    reply: "", input, status: "生成中",
  };
  const samples = [40_000, 160_000, 50_000];
  const updates = new ChatUpdates(turn, () => {}, undefined, undefined, undefined, () => now, undefined, () => samples);
  updates.imageStep("a", true);
  const first = { since: now, historical: true, estimateMs: 50_000 };
  samples.push(20_000);
  now += 4000;
  updates.partialImage("a", 1, sampleUrl);
  updates.imageStep("a", true);
  updates.imageStep("b", true);
  const second = { since: now, historical: true, estimateMs: 45_000 };
  assert.deepEqual(turn.imageTimings, [first, second]);
  now += 2000;
  updates.imageStep("a", false, true);
  assert.deepEqual(turn.imageTimings, [second]);
  updates.partialImage("preview", 1, sampleUrl);
  updates.imageStep("file", "reading");
  now += 3000;
  for (const id of ["b", "b", "preview", "file", "only-result"])
    updates.imageStep(id, false, false, sampleUrl);
  assert.deepEqual(updates.imageDurations, [5000]);
  assert.equal(turn.imageTimings, undefined);
});

test("对话本地 Codex 生图进度通过增量同步，停止后清除", async (t) => {
  const { provider, call, end } = fixture(t);
  const { state } = mockCodex(t);
  const choice = await provider(local);
  state.hold = true;
  const message = { type: "agentMessage", id: "intro", phase: "commentary" };
  const text = "我会把交领和西装剪裁融入同一套造型。";
  state.events.push(
    { method: "item/started", params: { item: message } },
    { method: "item/agentMessage/delta", params: { itemId: message.id, delta: "我会" } },
    { method: "item/completed", params: { item: { ...message, text } } },
    {
      method: "item/started",
      params: { item: { type: "imageGeneration", id: "img", status: "in_progress" } },
    },
  );
  const id = await call({ op: "chatSend", choice, input });
  /** 仅读取窗口订阅的增量，避免全量读取掩盖缺失字段。 */
  const progress = () => call({ op: "chatProgress", id });
  let delta = await progress();
  for (let i = 0; i < 80 && !delta?.imageGeneration; i++) {
    await tick();
    delta = await progress();
  }
  assert.equal(delta?.imageGeneration, true);
  assert.equal(delta.imageTimings?.[0]?.estimateMs, 45_000);
  assert.deepEqual(delta.activity, [text, "正在生成图片"]);
  assert.deepEqual(delta.operations, { 1: { kind: "draw", state: "running" } });
  assert.equal(delta.progress?.stage, "生成图片");
  assert.deepEqual(delta.progress.completed, ["连接服务", "准备上下文", "等待响应"]);
  await call({ op: "chatStop", id, turnId: delta.id });
  const stopped = await end(id);
  assert.equal(stopped.status, "已停止");
  assert.equal(stopped.imageGeneration, undefined);
  assert.equal(stopped.imageTimings, undefined);
  assert.equal(stopped.activity?.[0], text);
  assert.equal(stopped.reply, "");
});

test("对话摘要 · 计划增量只保留本轮最新公开快照，停止后仍可查看", async (t) => {
  const { provider, call, end } = fixture(t);
  const { state } = mockCodex(t);
  const choice = await provider(local);
  state.hold = true;
  const method = "turn/plan/updated";
  state.events.push(
    { method, params: { plan: [{ status: "pending", step: "旧方案" }] } },
    { method, params: { plan: [
      { status: "completed", step: "检查输入", extra: "不公开字段" },
      { status: "inProgress", step: "整理结果" },
      { status: "pending", step: "token=隐藏字段" },
    ] } },
    { method, params: { turnId: "other", plan: [{ status: "pending", step: "旁路步骤" }] } },
    { method, params: { plan: [{ status: "invalid", step: "错误状态" }] } },
  );
  const id = await call({ op: "chatSend", choice, input });
  let delta = await call({ op: "chatProgress", id });
  for (let i = 0; i < 80 && delta?.plan?.length !== 3; i++) {
    await tick();
    delta = await call({ op: "chatProgress", id });
  }
  assert.deepEqual(delta?.plan, [
    { status: "completed", step: "检查输入" },
    { status: "inProgress", step: "整理结果" },
    { status: "pending", step: "[已隐藏]" },
  ]);
  await call({ op: "chatStop", id, turnId: delta.id });
  const stopped = await end(id);
  assert.deepEqual(stopped.plan, delta.plan);
  assert.doesNotMatch(JSON.stringify(stopped), /隐藏字段|不公开字段|旁路步骤|错误状态/);
});

test("对话本地 Codex 按轮合并公开摘要和进度说明，只接收本轮推送的预测，不混入历史", async (t) => {
  const { call, end, state, messages, choice } = await accountBindingFixture(t);
  const method = "item/reasoning/summaryTextDelta";
  const item = { itemId: "r", summaryIndex: 0 };
  const prediction = "thread/prediction/updated";
  const result = { type: "completed", text: "请给出键盘测试清单" };
  state.events.push(
    { method, params: { ...item, turnId: "other", delta: "旁路摘要" } },
    { method, params: { ...item, delta: "正在排查" } },
    { method, params: { ...item, delta: "对话框" } },
    {
      method: "item/reasoning/textDelta",
      params: { ...item, delta: "原始字段" },
    },
    {
      method: "item/completed",
      params: {
        item: {
          type: "reasoning",
          id: "r",
          summary: ["正在排查对话框", "核对按键"],
          content: ["原始字段"],
        },
      },
    },
    {
      method: "turn/plan/updated",
      params: {
        plan: [
          { status: "inProgress", step: "检查焦点" },
          { status: "pending", step: "尚未开始" },
        ],
      },
    },
    {
      method: "item/started",
      params: {
        item: { type: "agentMessage", id: "c", phase: "commentary", text: "" },
      },
    },
    {
      method: "item/agentMessage/delta",
      params: { itemId: "c", delta: "正在" },
    },
    {
      method: "item/completed",
      params: {
        item: {
          type: "agentMessage",
          id: "c",
          phase: "commentary",
          text: "正在复核",
        },
      },
    },
    {
      method: "item/agentMessage/delta",
      params: { itemId: "late", delta: "补充" },
    },
    {
      method: "item/completed",
      params: {
        item: {
          type: "agentMessage",
          id: "late",
          phase: "commentary",
          text: "补充检查",
        },
      },
    },
    { method: prediction, params: { result } },
    {
      method: prediction,
      params: { threadId: "other", result: { ...result, text: "其他线程" } },
    },
    {
      method: prediction,
      params: {
        sourceTurnId: "other",
        result: { ...result, text: "过期建议" },
      },
    },
  );
  const id = await call({ op: "chatSend", choice, input, suggest: true });
  const first = await end(id);
  assert.equal(first.reply, "本机回复");
  assert.deepEqual(first.plan, [
    { status: "inProgress", step: "检查焦点" },
    { status: "pending", step: "尚未开始" },
  ]);
  assert.deepEqual(first.activity, [
    "正在排查对话框",
    "核对按键",
    "检查焦点",
    "正在复核",
    "补充检查",
  ]);
  assert.equal(followUp(first), result.text);
  assert.equal(
    messages.find((m) => m.method === "turn/start")?.params.summary,
    undefined,
  );
  assert.equal(messages.filter((m) => m.method === "turn/start").length, 1);
  assert(!messages.some((m) => m.method === "thread/prediction/request"));
  state.events = [];
  await call({ op: "chatSend", id, choice, input });
  const second = await end(id);
  assert.equal(second.activity, undefined);
  assert.equal(followUp(second), undefined);
  assert(!messages.some(m=>m.method==="thread/inject_items"));
  assert.doesNotMatch(JSON.stringify(messages.findLast(m=>m.method==="turn/start")), /测试清单|检查焦点|正在|补充|原始字段/);
  assert.equal(followUp((await call({op:"chatRead", id})).turns[0]),result.text);
});

test("对话补充建议使用同一模型和本轮文字，已有建议、失败、非法输出均不重试", async (t) => {
  const { provider, call, end, seen, queue, db } = fixture(t);
  const choice = await provider();
  queue.push(answer("下一步：可以试一下。"), answer("本轮回答"), answer("怎样验证？"));
  const id = await call({ op: "chatSend", choice, input: { text: "旧问题", files: [] }, suggest: true });
  assert.equal(followUp(await end(id)), "可以试一下。");
  assert.equal(seen.length, 1);
  await call({ op: "chatSend", id, choice, suggest: true, input: {
    text: "我的提问", files: [{ type: "text", name: "demo.txt", data: "附件内容" }],
  } });
  await end(id);
  await tick();
  const turns = db.chatTurns(id);
  assert.equal(turns.length, 2);
  assert.equal(turns[1].reply, "本轮回答");
  assert.equal(turns[1].prediction, "怎样验证？");
  assert.equal(seen.length, 3);
  assert.equal(seen[2].url, seen[1].url);
  assert.equal(seen[2].body.model, choice.model);
  const data = JSON.stringify(seen[2].body);
  assert.match(data, /我的提问/);
  assert.match(data, /本轮回答/);
  assert.doesNotMatch(data, /旧问题|附件内容|demo.txt|可以试一下/);
  for (const response of [answer("/plan"), new Response(null, { status: 500 })]) {
    queue.push(answer(), response);
    await call({ op: "chatSend", id, choice, input, suggest: true });
    assert.equal((await end(id)).status, "已完成");
    await tick();
    assert.equal(db.chatTurns(id).at(-1)?.prediction, undefined);
  }
  assert.equal(seen.length, 7);
  assert.doesNotMatch(JSON.stringify(seen[3].body), /怎样验证/);
});

test("对话补充建议不阻塞下一轮，迟到的结果不可覆盖新回答", async (t) => {
  const { provider, call, end, queue, db, seen } = fixture(t);
  const choice = await provider();
  let delayed!: ReadableStreamDefaultController<Uint8Array>;
  queue.push(answer(), new Response(new ReadableStream<Uint8Array>({
    /** 模拟无视客户端取消的网关。 */
    start(controller) { delayed = controller; },
  })), answer("下一步：新建议"));
  const id = await call({ op: "chatSend", choice, input, suggest: true });
  const first = await end(id);
  assert.equal(seen.length, 2);
  assert.deepEqual((await call({ op: "chatList" })).running, []);
  await call({ op: "chatSend", id, choice, input, suggest: true });
  const second = await end(id);
  delayed.enqueue(new Uint8Array(await answer("旧建议").arrayBuffer()));
  delayed.close();
  await tick();
  assert.equal(db.saveChatSuggestion(id, first.id, "迟到"), false);
  assert.deepEqual(db.chatTurns(id), [first, second]);
  assert.equal(followUp(second), "新建议");
});

test("对话补充建议在本地 Codex 使用隔离线程且不注入历史或附件", async (t) => {
  const { provider, call, end, db } = fixture(t);
  const { messages, state } = mockCodex(t);
  state.serviceTiers = [{ id: "priority" }];
  const choice = { ...await provider({ ...local, models: ["first"] }), speed: "fast" as const };
  const id = await call({ op: "chatSend", choice, suggest: true, input: {
    text: "请检查", files: [{ type: "text", name: "demo.txt", data: "附件内容" }],
  } });
  await end(id);
  for (let i = 0; i < 80 && !db.chatTurns(id)[0].prediction; i++) await tick();
  assert.equal(db.chatTurns(id)[0].prediction, "本机回复");
  const turns = messages.filter((m) => m.method === "turn/start");
  assert.equal(turns.length, 2);
  const thread = messages.findLast((m) => m.method === "thread/start")!.params;
  assert.equal(thread.model, choice.model);
  assert.equal(thread.isolatedDynamicTools, true);
  assert.deepEqual(thread.dynamicTools, []);
  assert.equal(turns[1].params.summary, undefined);
  assert.equal(turns[0].params.serviceTierForTurn, "priority");
  assert.equal(turns[1].params.serviceTierForTurn, undefined);
  assert.doesNotMatch(JSON.stringify(turns[1].params), /附件内容|demo.txt/);
  assert.equal(messages.some((m) => m.method === "thread/inject_items"), false);
});

test("对话下一步建议只接受已完成轮次的单行预测或明确提议，排除命令、引用和代码", () => {
  const turn = {
    status: "已完成" as const,
    reply: "**下一步建议**：核对焦点。",
  };
  assert.equal(followUp({ ...turn, prediction: "优先预测" }), "优先预测");
  assert.equal(followUp(turn), "核对焦点。");
  for (const status of ["生成中", "已停止", "失败"] as const)
    assert.equal(
      followUp({ ...turn, status, prediction: "不要填入" }),
      undefined,
    );
  for (const prediction of [
    "/new",
    "$demo",
    "两行\n文本",
    "a\u202eb",
    "长".repeat(201),
  ])
    assert.equal(followUp({ ...turn, prediction }), "核对焦点。");
  for (const reply of [
    "没有建议。",
    "我可以看到这张图片。",
    "> 下一步：来自引用",
    "~~~md\n下一步：来自代码块\n~~~",
    "下一步：/plan",
    "    下一步：缩进代码",
  ])
    assert.equal(followUp({ ...turn, reply }), undefined);
  assert.equal(
    followUp({ ...turn, reply: "## 下一步\n\n1. 补上测试。\n2. 复核。" }),
    "补上测试。",
  );
  assert.equal(
    followUp({ ...turn, reply: "可以继续补充验证步骤。" }),
    "补充验证步骤。",
  );
  assert.equal(
    followUp({
      ...turn,
      reply: "如果你愿意，我下一步可以直接帮你复测切换操作。",
    }),
    "复测切换操作。",
  );
});

test("对话本地 Codex 未登录或未隔离时禁止交付内容，停止和解析异常不回显原文", async (t) => {
  const { call, provider, end, seen } = fixture(t);
  const { messages, state } = mockCodex(t);
  const choice = await provider(local);
  state.login = false;
  await assert.rejects(call({ op: "chatModels", data: local }), /ChatGPT 登录/);
  state.login = true;
  state.canDraw = false;
  state.isolated = false;
  const id = await call({ op: "chatSend", choice, input });
  assert.match((await end(id)).error!, /未确认无工具/);
  assert(!JSON.stringify(messages).includes(input.text));
  state.isolated = true;
  state.malformed = true;
  await call({ op: "chatSend", id, choice, input });
  const error = await end(id);
  assert.equal(error.status, "失败");
  assert.doesNotMatch(error.error!, /不应回显/);
  state.malformed = false;
  state.hold = true;
  await call({ op: "chatSend", id, choice, input });
  await tick();
  const active = (await call({ op: "chatRead", id })).turns.at(-1)!;
  await call({ op: "chatStop", id, turnId: active.id });
  assert.equal((await end(id)).status, "已停止");
  assert.equal(state.killed, 1);
  assert(!messages.some((m) => m.method === "thread/inject_items"));
  assert.equal(seen.length, 0);
});

test("对话协议限制根地址、模型编号、附件与未授权字段", () => {
  for (const host of [
    "http:///v1",
    "http://host:99999/v1",
    "http://user:secret@example.test/v1",
    "ftp://example.test/v1",
    "https://u:p@example.org",
    "file:///tmp",
    "https://host/v1?key=x",
    "https://example.org/#path",
    "https://host\\bad",
  ]) {
    assert.equal(modelHost.safeParse(host).success, false);
  }
  assert.equal(
    modelHost.parse("http://localhost:8080/v1/"),
    "http://127.0.0.1:8080/v1",
  );
  for (const models of [[], ["model", "model"], ["two models"]])
    assert.equal(
      request.safeParse({ op: "chatSaveProvider", data: { ...base, models } })
        .success,
      false,
    );
  const choice: ChatChoice = {
    providerId: randomUUID(),
    host: base.host,
    mode: "chat",
    protocol: "chat",
    effort: "auto",
    model: "model",
  };
  for (const file of [
    { type: "text", name: "../file", data: "a" },
    { type: "image/svg+xml", name: "demo.svg", data: "test" },
    { type: "text", name: "a", data: "", path: "/tmp" },
  ])
    assert.equal(
      request.safeParse({
        op: "chatSend",
        choice,
        input: { text: "", files: [file] },
      }).success,
      false,
    );
  assert.equal(
    request.safeParse({ op: "chatSend", choice, input, tools: ["shell"] })
      .success,
    false,
  );
});

test("对话自定义供应商支持任意 HTTP 和 HTTPS 站点并保留端口与网关路径", async (t) => {
  const { provider, call, seen, queue, end } = fixture(t);
  // 使用文档示例地址和 fetch 替身，覆盖公网地址格式，不连接外部站点。
  for (const host of [
    "http://203.0.113.20:23100/v1",
    "http://gateway.example.test:8080/team/v1",
    "http://[2001:db8::7]:9090/proxy",
    "http://inference:8080",
    "https://gateway.example.test:8443/custom/v1",
  ]) {
    assert.equal(modelHost.parse(host + "/"), host);
    const choice = await provider({ name: host, host, token: randomUUID() });
    const data = { id: choice.providerId, host, protocol: choice.protocol };
    queue.push(
      Response.json({ data: [{ id: choice.model }] }),
      answer(),
      answer(),
    );
    assert.deepEqual(await call({ op: "chatModels", data }), [choice.model]);
    await call({ op: "chatTest", data, model: choice.model });
    const thread = await call({ op: "chatSend", choice, input });
    assert.equal((await end(thread)).status, "已完成");
    assert.deepEqual(
      seen.slice(-3).map((r) => r.url),
      [
        host + "/models",
        host + "/chat/completions",
        host + "/chat/completions",
      ],
    );
  }
});

test("对话供应商密钥绑定、测试和目录隔离，停用与删除后不静默切换", async (t) => {
  const { provider, call, engine, db, seen, queue, end } = fixture(t);
  const token = randomUUID();
  const a = await provider({ token });
  const b = await provider({ name: "自定义", models: ["local"] });
  const id = a.providerId;
  const listed = await call({ op: "chatProviders" });
  assert.ok(listed[0].hasKey && listed[0].preferred === "model-A");
  assert.ok(
    !JSON.stringify(listed).includes(token) && !("cipher" in listed[0]),
  );
  assert.ok(!JSON.stringify(db.chatProviders()).includes(token));
  assert.equal(
    describeAction(
      { op: "chatSaveProvider", data: { ...base, token } },
      id,
      false,
    ),
    undefined,
  );
  await call({ op: "chatSaveProvider", data: { ...base, id, name: "改名" } });
  const access = { id, protocol: a.protocol, host: a.host };
  await assert.rejects(
    call({
      op: "chatModels",
      data: { ...access, host: "https://elsewhere.test" },
    }),
    /重新输入密钥/,
  );
  await assert.rejects(
    call({
      op: "chatSaveProvider",
      data: { ...base, id, protocol: "responses" },
    }),
    /重新输入密钥/,
  );
  assert.equal(seen.length, 0);
  queue.push(
    Response.json({ data: [{ id: "模型" }, { id: "模型" }, { invalid: 1 }] }),
    answer(),
    answer(),
  );
  assert.deepEqual(await call({ op: "chatModels", data: access }), ["模型"]);
  await call({ op: "chatTest", data: access, model: a.model });
  assert.equal((await call({ op: "chatList" })).threads.length, 0);
  assert.ok(
    seen[0].url === base.host + "/models" &&
      seen[1].url === base.host + "/chat/completions",
  );
  assert.ok(
    seen.every((x) => x.headers.get("authorization") === "Bearer " + token),
  );
  const thread = await call({ op: "chatSend", input, choice: a });
  assert.equal((await end(thread)).status, "已完成");
  assert.equal(
    JSON.stringify(await engine.handle({ op: "state" })).includes("生成示例"),
    false,
  );
  assert.doesNotMatch(JSON.stringify(engine.export()), /model|生成示例/);
  await call({ op: "chatDefault", id, model: "model-B" });
  await call({ op: "chatSaveProvider", data: { ...base, id, enabled: false } });
  assert.equal((await call({ op: "chatProviders" }))[1].preferred, b.model);
  await assert.rejects(
    call({ op: "chatSend", id: thread, choice: a, input }),
    /重新选择/,
  );
  await call({ op: "chatRemoveProvider", id });
  await assert.rejects(
    call({ op: "chatSend", id: thread, choice: a, input }),
    /已移除/,
  );
  await assert.rejects(
    call({ op: "chatSend", id: thread, choice: b, input }),
    /确认/,
  );
  assert.equal(seen.length, 3);
  queue.push(answer());
  await (await reviewedHandoff(engine,thread,b,input.text)).send();
  assert.equal((await end(thread)).status, "已完成");
  assert.ok(!seen.at(-1)!.headers.has("authorization"));
});

test("对话计划、多轮上下文、分支、跨项目搜索、分组归档与删除互相隔离", async (t) => {
  const { provider, call, db, seen, queue, end } = fixture(t);
  const choice = await provider();
  const projectId = await call({
    op: "chatProject",
    name: "产品",
    pinned: false,
  });
  queue.push(answer("旧回答"), answer("新回答"), answer("分支回答"));
  const id = await call({
    op: "chatSend",
    input,
    projectId,
    choice: { ...choice, mode: "plan", effort: "high" },
  });
  const first = await end(id);
  await call({
    op: "chatSend",
    id,
    choice,
    input: { ...input, text: "接着说" },
  });
  const second = await end(id);
  assert.equal(seen[0].body.reasoning_effort, "high");
  assert.match(JSON.stringify(seen[0].body), /Orbit/);
  assert.match(JSON.stringify(seen[0].body), /计划模式/);
  assert.doesNotMatch(JSON.stringify(seen[1].body), /计划模式/);
  const fork = await call({
    op: "chatFork",
    id,
    turnId: first.id,
    before: false,
  });
  const edited = await call({
    op: "chatFork",
    id,
    turnId: second.id,
    before: true,
  });
  assert.equal(db.chatTurns(edited).length, 1);
  await call({ op: "chatSend", id: fork, choice, input });
  await end(fork);
  assert.match(JSON.stringify(seen[2].body), /旧回答/);
  assert.doesNotMatch(JSON.stringify(seen[2].body), /接着说|新回答/);
  await call({
    op: "chatUpdate",
    id: fork,
    data: { title: "新标题", pinned: true, projectId: null },
  });
  for (const query of ["新标题", "分支回答"])
    assert.deepEqual(await call({ op: "chatSearch", query }), [fork]);
  assert.deepEqual(await call({ op: "chatSearch", query: "分支回答", limit: 1 }), [fork]);
  assert.deepEqual(await call({ op: "chatSearch", query: "%" }), []);
  await call({ op: "chatArchiveProject", id: projectId });
  assert.ok(db.chatThread(id).archived && db.chatThread(fork).pinned);
  await assert.rejects(call({ op: "chatSend", id, choice, input }), /恢复/);
  await call({ op: "chatRemoveProject", id: projectId });
  assert.equal(db.chatThread(id).projectId, undefined);
  await call({ op: "chatDelete", id });
  assert.equal(db.chatTurns(id).length, 0);
  assert.equal(db.chatTurns(fork).length, 2);
});

test("对话过程合并本轮搜索和命令，保留顺序与用时，仅传脱敏的公开说明", async (t) => {
  const { state } = mockCodex(t);
  const { provider, call, end, db } = fixture(t);
  const choice = await provider(local);
  state.canSearch = true;
  const search = { type: "webSearch", id: "s", query: "资料" };
  const command = {
    type: "commandExecution",
    id: "c",
    command: "git status",
    cwd: "隐藏目录",
  };
  const finish = {
    ...command,
    durationMs: 5000,
    exitCode: 0,
    aggregatedOutput: "隐藏输出",
  };
  state.events = [
    { method: "item/started", params: { item: search } },
    { method: "item/started", params: { item: command } },
    {
      method: "item/completed",
      params: {
        item: {
          ...search,
          action: { type: "search", queries: ["版本说明", "发布记录"] },
        },
      },
    },
    { method: "item/completed", params: { item: finish } },
    { method: "item/completed", params: { item: finish } },
    {
      method: "item/completed",
      params: {
        item: {
          ...command,
          id: "d",
          command: "demo --password 隐藏参数",
          exitCode: 1,
        },
      },
    },
    {
      method: "item/completed",
      params: { item: { ...search, id: "z", query: "token=隐藏凭据" } },
    },
    {
      method: "item/completed",
      params: {
        item: { ...search, id: "x", query: "隐藏轮次" },
        turnId: "other",
      },
    },
    {
      method: "item/completed",
      params: {
        item: { ...command, id: "y", command: "隐藏线程" },
        threadId: "other",
      },
    },
  ];
  const id = await call({ op: "chatSend", choice, input });
  const result = await end(id);
  assert.equal(result.reply, "本机回复");
  assert.equal(result.stats?.toolCalls, 4);
  assert.equal(result.activity?.[0], "已搜索网页：版本说明、发布记录");
  assert.match(result.activity![1], /已运行 git status.*5 秒/);
  assert.match(result.activity![2], /运行失败/);
  assert.deepEqual(result.operations?.[2], {
    kind: "command",
    state: "failed",
    error: "命令退出码 1",
  });
  assert.doesNotMatch(
    JSON.stringify(db.chatTurns(id)),
    /隐藏(目录|输出|参数|凭据|轮次|线程)/,
  );
  assert.doesNotMatch(
    JSON.stringify(capturePortable(db, ["chat"], "1.0.0", 1)),
    /版本说明|git status/,
  );
});

test("对话过程逐段保留文件、命令、图像和说明，缩略图只关联本轮唯一的副本", async (t) => {
  const { state } = mockCodex(t);
  const { provider, call, end } = fixture(t);
  const choice = await provider(local);
  const file = {
    name: "preview.png",
    type: "image/png" as const,
    data: "YWJj",
  };
  state.events = [
    { type: "agentMessage", id: "a", phase: "commentary", text: "检查文件" },
    {
      type: "commandExecution",
      id: "cmd",
      command: "git status",
      commandActions: [
        { type: "read", path: "隐藏目录" },
        { type: "search", query: "隐藏字段" },
        { type: "unknown" },
      ],
    },
    { type: "agentMessage", id: "b", phase: "commentary", text: "核对图片" },
    { type: "imageView", id: "seen", path: "/隐藏目录/preview.png" },
    { type: "imageView", id: "other", path: "/隐藏目录/other.png" },
    {
      type: "fileChange",
      id: "edit",
      changes: [{ diff: "隐藏字段" }],
      status: "completed",
    },
  ].map((item) => ({ method: "item/completed", params: { item } }));
  for (const files of [[file], [file, file]]) {
    const turn = await end(
      await call({ op: "chatSend", choice, input: { ...input, files } }),
    );
    assert.deepEqual(turn.activity, [
      "检查文件",
      "已运行 git status",
      "核对图片",
      "已查看图像 preview.png",
      "已查看图像 other.png",
      "已修改文件",
    ]);
    assert.deepEqual(turn.operations?.[1]?.actions, {
      read: 1,
      search: 1,
      other: 1,
    });
    assert.equal(
      turn.operations?.[3]?.imageIndex,
      files.length === 1 ? 0 : undefined,
    );
    assert.equal(turn.operations?.[4]?.imageIndex, undefined);
    assert.equal(turn.stats?.toolCalls, 4);
    assert.doesNotMatch(JSON.stringify(turn), /隐藏目录|隐藏字段/);
  }
});

test("对话 Responses 保留各类公开操作，忽略代码、工具参数和返回值", async (t) => {
  const { provider, call, queue, end } = fixture(t);
  const choice = await provider({ protocol: "responses" });
  queue.push(
    Response.json({
      output_text: "完成",
      output: [
        {
          id: "a",
          type: "file_search_call",
          queries: ["说明书"],
          results: ["隐藏内容"],
        },
        { id: "b", type: "code_interpreter_call", code: "隐藏代码" },
        {
          id: "c",
          type: "mcp_call",
          name: "lookup",
          arguments: "隐藏参数",
          output: "隐藏输出",
        },
        { id: "d", type: "image_generation_call", result: "隐藏图片" },
      ],
    }),
  );
  const turn = await end(await call({ op: "chatSend", choice, input }));
  assert.deepEqual(
    Object.values(turn.operations!).map((op) => op.kind),
    ["fileSearch", "code", "tool", "draw"],
  );
  assert.match(turn.activity![0], /说明书/);
  assert.doesNotMatch(JSON.stringify(turn), /隐藏/);
});

test("对话过程在滚动窗口内保持事件类型，忽略过期回执且只补全缺失搜索词", async (t) => {
  const { provider } = fixture(t);
  const turn: ChatTurn = {
    id: "turn",
    time: 1000,
    choice: await provider(),
    providerName: "模拟",
    reply: "",
    input,
    status: "生成中",
  };
  const updates = new ChatUpdates(turn, () => {});
  updates.operation("search", "old", false, { query: "旧条目" });
  updates.operation("command", "cmd", true, {
    command: "git worktree add -b test",
  });
  updates.operation("command", "cmd", false, { durationMs: 50 });
  updates.operation("search", "new", false, {});
  updates.operation("search", "new", false, { action: { query: "补全" } });
  updates.operation("search", "page", false, {
    action: { type: "openPage", url: "https://example.com/a?sig=隐藏参数" },
  });
  for (let i = 0; i < 117; i++) updates.step("line" + i, "已运行命令");
  updates.operation("search", "old", false, { query: "旧条目" });
  assert.equal(turn.activity?.length, 120);
  assert.deepEqual(turn.activity?.slice(0, 3), [
    "已运行 git worktree add -b test · 50 毫秒",
    "已搜索网页：补全",
    "已搜索网页：打开网页 · example.com",
  ]);
  assert.deepEqual(
    Object.values(turn.operations!).map((op) => op.kind),
    ["command", "search", "search"],
  );
  assert.equal(updates.finishStats(100).toolCalls, 4);
});

test("对话 Responses 搜索支持流式与完整结果，完成帧不重复计数，过程不重放", async (t) => {
  const { provider, call, queue, seen, end } = fixture(t);
  const choice = await provider({ protocol: "responses" });
  const item = {
    type: "web_search_call",
    id: "x",
    action: { type: "search", query: "版本说明", sources: ["隐藏来源"] },
  };
  const response = {
    output_text: "完成",
    output: [item, { ...item, id: "y", action: undefined }],
  };
  queue.push(
    stream(
      { type: "response.output_item.added", item },
      {
        type: "response.output_item.done",
        item: { type: item.type, id: item.id },
      },
      { type: "response.completed", response },
    ),
    Response.json(response),
  );
  const id = await call({ op: "chatSend", choice, input });
  const first = await end(id);
  await call({ op: "chatSend", choice, input, id });
  for (const turn of [first, await end(id)]) {
    assert.equal(turn.stats?.toolCalls, 2);
    assert.deepEqual(turn.activity, ["已搜索网页：版本说明", "已搜索网页"]);
    assert.doesNotMatch(JSON.stringify(turn), /隐藏来源/);
  }
  assert.doesNotMatch(JSON.stringify(seen[1].body), /版本说明/);
});

test("对话 Responses 正文为空时也推送公开进度，定稿覆盖片段，摘要不进入下轮", async (t) => {
  // 引擎构造时复制宿主回调，先接好监听再切换每次等待的接收方。
  let notify: (id: string) => void;
  const { provider, call, queue, seen, end } = fixture(t, ":memory:", (kind, id) => {
    if (kind === "chatProgress") notify(id);
  });
  const choice = await provider({ protocol: "responses" });
  let pending!: ReadableStreamDefaultController<Uint8Array>;
  queue.push(
    new Response(
      new ReadableStream({
        /** 分开送达摘要和回答，断言收到进度时尚无正文。 */
        start(controller) {
          pending = controller;
        },
      }),
    ),
  );
  /** 通过真实的节流通知等待快照，无需猜测模型延迟。 */
  function nextProgress() {
    return new Promise<string>((resolve) => {
      notify = resolve;
    });
  }
  /** 一次写入一帧模拟的 SSE 数据。 */
  function emit(event: object) {
    pending.enqueue(Buffer.from("data: " + JSON.stringify(event) + "\n\n"));
  }
  const item = { item_id: "s", summary_index: 0 };
  const ready = nextProgress();
  const id = await call({ op: "chatSend", choice, input });
  emit({ type: "response.reasoning_text.delta", ...item, delta: "原始字段" });
  emit({
    type: "response.reasoning_summary_text.delta",
    ...item,
    delta: "正在",
  });
  emit({
    type: "response.reasoning_summary_text.delta",
    ...item,
    delta: "核对消息",
  });
  assert.equal(await ready, id);
  const progress = (await call({ op: "chatProgress", id }))!;
  assert.equal(progress.reply, "");
  assert.deepEqual(progress.activity, ["正在核对消息"]);
  assert.deepEqual(progress.progress?.completed, ["准备上下文", "连接服务", "等待响应"]);
  const updated = nextProgress();
  emit({
    type: "response.reasoning_summary_text.done",
    ...item,
    text: "核对消息",
  });
  assert.equal(await updated, id);
  const current = await call({ op: "chatRead", id });
  assert.ok(current.revision! > progress.revision);
  assert.deepEqual(current.turns.at(-1)!.activity, ["核对消息"]);
  const response = {
    output: [
      {
        id: "s",
        type: "reasoning",
        summary: [{ type: "summary_text", text: "核对消息" }],
        content: [{ type: "text", text: "原始字段" }],
      },
      {
        type: "message",
        content: [{ type: "output_text", text: "下一步：验证键盘。" }],
      },
    ],
  };
  emit({ type: "response.completed", response });
  pending.close();
  const first = await end(id);
  assert.equal(first.reply, "下一步：验证键盘。");
  assert.deepEqual(first.activity, ["核对消息"]);
  assert.ok(typeof first.elapsedMs==="number" && first.elapsedMs>=0);
  assert.equal(first.toolActivity,undefined);
  assert.equal(followUp(first), "验证键盘。");
  assert.equal(await call({ op: "chatProgress", id }), null);
  assert.equal(seen.length, 1);
  queue.push(Response.json(response));
  await call({ op: "chatSend", id, choice, input });
  assert.deepEqual((await end(id)).activity, ["核对消息"]);
  assert.doesNotMatch(JSON.stringify(seen[1].body), /核对消息|原始字段/);
});

test("对话 Responses 仅在直连且指定推理强度时随原请求开启摘要，不向兼容网关追加参数", async (t) => {
  const { provider, call, queue, seen, end } = fixture(t);
  const direct = await provider({
    protocol: "responses",
    host: "https://api.openai.com/v1",
  });
  const gateway = await provider({ name: "模拟网关", protocol: "responses" });
  for (const choice of [
    direct,
    { ...direct, effort: "high" },
    { ...gateway, effort: "high" },
  ]) {
    queue.push(
      stream(
        {
          type: "response.reasoning_summary_part.done",
          item_id: "r",
          summary_index: 0,
          part: { type: "summary_text", text: "检查参数" },
        },
        { type: "response.completed", response: { output_text: "正常" } },
      ),
    );
    const result = await end(await call({ op: "chatSend", choice, input }));
    assert.deepEqual(result.activity, ["检查参数"]);
  }
  assert.deepEqual(
    seen.map((r) => r.body.reasoning),
    [undefined, { effort: "high", summary: "auto" }, { effort: "high" }],
  );
});

test("对话三种协议解析增量、UTF-8 分包、附件和完成事件，忽略推理与工具元数据", async (t) => {
  const { provider, call, seen, queue, end } = fixture(t);
  const token = randomUUID();
  const prompt = {
    text: "分析",
    files: [
      { name: "demo.png", type: "image/png" as const, data: "YWJj" },
      { name: "demo.txt", type: "text" as const, data: "测试正文" },
    ],
  };
  const a = await provider({ token });
  const b = await provider({ name: "B", protocol: "responses", token });
  const c = await provider({ name: "C", protocol: "messages", token });
  queue.push(
    stream(
      { choices: [{ delta: { reasoning_content: "忽略" } }] },
      { choices: [{ delta: { content: "答" } }] },
      { choices: [{ delta: { content: "复" }, finish_reason: "stop" }] },
    ),
    stream(
      { type: "response.output_text.delta", delta: "答复" },
      { type: "response.completed", response: { output_text: "答复" } },
    ),
    stream(
      {
        type: "content_block_delta",
        delta: { type: "thinking_delta", thinking: "忽略" },
      },
      {
        type: "content_block_delta",
        delta: { type: "text_delta", text: "答复" },
      },
      { type: "message_stop" },
    ),
  );
  for (const choice of [a, b, c]) {
    const last = await end(
      await call({ op: "chatSend", choice, input: prompt }),
    );
    assert.equal(last.reply, "答复");
    assert.equal(last.activity, undefined);
    assert.equal(last.status, "已完成");
  }
  assert.ok(seen[1].url.endsWith("/responses") && seen[1].body.store === false);
  assert.ok(
    seen[2].url.endsWith("/messages") &&
      seen[2].headers.get("x-api-key") === token &&
      !seen[2].headers.has("authorization"),
  );
  for (const req of seen) assert.match(JSON.stringify(req.body), /测试正文/);
  assert.match(JSON.stringify(seen[0].body), /image_url/);
  assert.match(JSON.stringify(seen[1].body), /input_image/);
  assert.match(JSON.stringify(seen[2].body), /media_type/);
});

test("对话过程 · 重复序号、明确截断与最终分片按同一请求保存，不重发", async t => {
  const {provider,call,queue,seen,end}=fixture(t);
  const choice=await provider({protocol:"responses"});
  const part = {type:"response.output_text.delta",delta:"保留",sequence_number:1};
  queue.push(stream(part, part, {...part,sequence_number:0,delta:"旧修订"},
    {...part,sequence_number:2}, {type:"response.incomplete",response:{incomplete_details:{reason:"max_output_tokens"}}}));
  const result=await end(await call({op:"chatSend",choice,input}));
  assert.equal(result.reply,"保留保留");
  assert.equal(result.truncated,true);
  assert.equal(result.status,"失败");
  assert.equal(result.activity,undefined);
  const compatible = await provider({name:"兼容",protocol:"chat"});
  queue.push(stream({choices:[{delta:{content:"尾段"},finish_reason:"length"}]}));
  const next=await end(await call({op:"chatSend",choice:compatible,input}));
  assert.equal(next.reply,"尾段");
  assert.equal(next.truncated,true);
  assert.equal(next.status,"失败");
  assert.equal(seen.length,2);
});

test("对话过程 · 原生事件逆序、晚到阶段、计划回退与迟到回执通过增量和历史复核", async t => {
  const {provider,call,db,end}=fixture(t);
  const {state,messages}=mockCodex(t);
  const choice=await provider(local);
  /** 在 CLI 替身上逐帧生成真实协议输入，不使用命令文本作为配对标识。 */
  function command(id:string,started:boolean,exitCode=0) {
    return {method:started?"item/started":"item/completed",params:{item:{
      id:"rpc-private-"+id,type:"commandExecution",command:"cat /private/隐藏命令参数",
      aggregatedOutput:"私有输出",exitCode
    }}};
  }
  /** 回到第 2 步时保留 C 的第 3 步身份。 */
  function progress(active:number) {
    return {method:"turn/plan/updated",params:{plan:["定位入口","再次修复","验证"].map((step,index)=>({
      step,status:active===index?"inProgress":active>index?"completed":"pending"
    }))}};
  }
  state.hold=true;
  state.events=[
    progress(1),command("A",true),command("B",true),command("B",false),command("A",false),
    progress(2),command("C",true),progress(1),progress(1),
    {method:"item/agentMessage/delta",params:{itemId:"late",delta:"这是一段公开说明"}},
    command("D",true),command("C",false,1),command("D",false),command("C",true),command("C",false,1),
    {method:"item/completed",params:{item:{type:"agentMessage",id:"late",phase:"commentary",text:"这是一段公开说明"}}},
    {method:"item/agentMessage/delta",params:{itemId:"late",delta:"迟到增量不应附加"}},
    {method:"item/completed",params:{item:{type:"agentMessage",id:"late",phase:"commentary",text:"这是一段公开说明"}}},
  ];
  const id=await call({op:"chatSend",input,choice});
  let delta=await call({op:"chatProgress",id});
  for(let i=0;i<100 && delta?.activity?.length!==8;i++) {
    await tick();
    delta=await call({op:"chatProgress",id});
  }
  assert.deepEqual(delta?.activityEntries?.map(x=>x.order),[1,2,3,4,5,6,7,8]);
  assert.equal(delta?.activityEntries?.[5].returned,true);
  assert.equal(delta?.activity?.[6],"这是一段公开说明");
  assert.equal(delta?.reply,"");
  assert.equal(delta?.operations?.[4].error,"命令退出码 1");
  assert.equal(delta?.operations?.[7].state,"done");
  assert.doesNotMatch(JSON.stringify(delta),/rpc-private|隐藏命令参数|私有输出/);
  assert.ok(delta);
  await call({op:"chatStop",id,turnId:delta.id});
  assert.equal((await end(id)).status,"已停止");
  assert.deepEqual(db.chatTurns(id)[0].activityEntries,delta.activityEntries);
  assert.equal(messages.filter(m=>m.method==="turn/start").length,1);
});

test("对话异常和断流不冒充成功，错误脱敏，重试只替换未完成轮次", async (t) => {
  const { provider, call, seen, queue, end, db } = fixture(t);
  const choice = await provider();
  queue.push(
    new Response("私有错误片段", { status: 401 }),
    Response.redirect("https://elsewhere.test"),
    new Response("私有错误片段"),
    stream({ choices: [{ delta: { content: "部分内容" } }] }),
    answer(),
  );
  const id = await call({ op: "chatSend", input, choice });
  for (const reason of [/认证/, /重定向/, /协议/, /完整/]) {
    const failed = await end(id);
    assert.equal(failed.status, "失败");
    assert.match(failed.error!, reason);
    assert.doesNotMatch(JSON.stringify(failed), /私有错误片段/);
    await call({ op: "chatSend", id, choice, input, retry: failed.id });
  }
  const last = await end(id);
  assert.equal(last.status, "已完成");
  assert.equal(db.chatTurns(id).length, 1);
  assert.equal(seen.length, 5);
  assert.doesNotMatch(JSON.stringify(seen.at(-1)!.body), /部分内容/);
  await assert.rejects(
    call({ op: "chatSend", id, choice, input, retry: last.id }),
    /已变化/,
  );
});

test("对话消息队列按会话串行，停止暂停，恢复时保留编辑和顺序", async t => {
  const { provider, call, queue, db, end, seen } = fixture(t);
  const choice = await provider();
  queue.push(new Response(new ReadableStream()), answer(), answer(), answer());
  const send = { op: "chatSend" as const, choice, input };
  const id = await call(send);
  const queueAfter = db.chatTurns(id)[0].id;
  for (const text of ["一", "二", "三"])
    await call({ ...send, id, queueAfter, input: { text, files: [] } });
  const read = await call({ op: "chatRead", id });
  const [a, b, c] = read.queue!.items;
  assert(!a.steerable);
  const command = { op: "chatQueue" as const, id, item: c.id, version:read.queue!.version };
  await assert.rejects(call({ ...command, action: "steer", turnId: queueAfter }));
  const removed=await call({ ...command, action: "remove", item: b.id });
  await assert.rejects(call({...command,action:"up"}),/队列状态已变化/);
  command.version=removed.version;
  command.version=(await call({ ...command, action: "up" })).version;
  command.version=(await call({ ...command, action: "edit", text: "新版" })).version;
  const other = await call(send);
  await end(other);
  assert.equal((await call({ op: "chatRead", id: other })).queue, undefined);
  await call({ op: "chatStop", id, turnId: queueAfter });
  assert((await call({ op: "chatRead", id })).queue?.paused);
  assert.equal(seen.length, 2);
  await assert.rejects(call({ ...send, id, queueAfter }));
  await call({ ...command, version:(await call({op:"chatRead",id})).queue!.version, action: "resume" });
  assert.equal((await end(id)).status, "已完成");
  assert.deepEqual(db.chatTurns(id).map(v => v.input.text), [input.text, "新版", "一"]);
  assert.equal(seen.length, 4);
});

test("对话本地 Codex 引导只追加到匹配轮次，回执异常暂停，成功不重复发送", async t => {
  const { provider, call, db, end } = fixture(t);
  const { state, messages } = mockCodex(t);
  const choice = await provider(local);
  state.hold = true;
  const send = { op: "chatSend" as const, choice, input };
  const id = await call(send);
  const queueAfter = db.chatTurns(id)[0].id;
  const read = () => call({ op: "chatRead", id });
  await call({ ...send, id, queueAfter, input: { text: "补充", files: [] } });
  for (let i = 0; i < 80 && !(await read()).queue?.items[0].steerable; i++) await tick();
  const item = (await read()).queue!.items[0];
  assert(item.steerable);
  await call({ ...send, id, queueAfter, choice: { ...choice, speed: "fast" }, input: { text: "换速", files: [] } });
  const otherSpeed = (await read()).queue!.items[1];
  assert(!otherSpeed.steerable);
  await call({ op: "chatQueue", id, version:(await read()).queue!.version, item: otherSpeed.id, action: "remove" });
  const steer = { op: "chatQueue" as const, id, version:(await read()).queue!.version, turnId: queueAfter, item: item.id, action: "steer" as const };
  await assert.rejects(call({ ...steer, turnId: randomUUID() }));
  state.rejectSteer = true;
  await call(steer);
  for (let i = 0; i < 80 && (await read()).queue?.pending; i++) await tick();
  assert((await read()).queue?.paused);
  assert.equal((await read()).turns[0].input.text, input.text);
  state.rejectSteer = false;
  await call({...steer,version:(await read()).queue!.version});
  const turn = await end(id);
  assert.equal(turn.input.text, input.text + "\n\n补充");
  assert.equal(turn.reply, "接收完成");
  assert.equal((await read()).queue, undefined);
  assert.equal(messages.filter(m => m.method === "turn/start").length, 1);
});

test("对话同会话互斥，停止后晚到回复无法覆盖重试，其他会话不受影响", async (t) => {
  const { provider, call, db, queue, end } = fixture(t);
  const choice = await provider();
  let pending: ReadableStreamDefaultController<Uint8Array>;
  queue.push(
    new Response(
      new ReadableStream({
        /** 挂起首轮请求，手动控制停止后的迟到响应。 */
        start(c) {
          pending = c;
        },
      }),
    ),
    answer(),
    answer(),
  );
  const id = await call({ op: "chatSend", choice, input });
  const turn = db.chatTurns(id)[0];
  await assert.rejects(call({ op: "chatSend", id, choice, input }), /先停止/);
  await assert.rejects(
    call({ op: "chatRemoveProvider", id: choice.providerId }),
    /先停止/,
  );
  const other = await call({ op: "chatSend", choice, input });
  assert.equal((await end(other)).status, "已完成");
  await call({ op: "chatStop", id, turnId: turn.id });
  assert.equal(db.chatTurns(id)[0].status, "已停止");
  await call({ op: "chatSend", id, choice, input, retry: turn.id });
  pending!.enqueue(
    Buffer.from(
      'data: {"choices":[{"delta":{"content":"旧请求"}}]}\n\ndata: [DONE]\n\n',
    ),
  );
  pending!.close();
  await call({ op: "chatStop", id, turnId: turn.id });
  assert.equal((await end(id)).reply, "模拟完成");
  assert.equal(db.chatTurns(id).length, 1);
});

test("对话回写失败保留内存结果且不自动重发，恢复后可继续", async (t) => {
  const { call, provider, queue, seen, end, db } = fixture(t);
  const choice = await provider();
  const write = db.putChatTurn.bind(db);
  let block = true;
  t.mock.method(
    db,
    "putChatTurn",
    (thread: string, turn: Parameters<Store["putChatTurn"]>[1]) => {
      if (block && turn.status === "已完成") throw Error("存储失败");
      write(thread, turn);
    },
  );
  queue.push(answer("待复制的结果"), answer("新内容"));
  const id = await call({ op: "chatSend", input, choice });
  const failed = await end(id);
  assert.equal(failed.reply, "待复制的结果");
  assert.match(failed.error!, /复制/);
  assert.equal(seen.length, 1);
  block = false;
  await call({ op: "chatSend", input, choice, id });
  assert.equal((await end(id)).status, "已完成");
  assert.equal(db.chatTurns(id)[0].status, "失败");
  assert.equal(seen.length, 2);
  assert.doesNotMatch(JSON.stringify(seen.at(-1)!.body), /待复制的结果/);
});

test("对话跨 v3 增表迁移只备份一次，重启标记中断不自动发送", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hub-chat-db-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "hub.sqlite");
  const initial = new Store(file);
  initial.setPrefs({ ...initial.settings(), pause: true });
  initial.close();
  const prior = new DatabaseSync(file);
  prior.exec(
    "DROP TABLE codex_bindings; DROP TABLE chat_turns; DROP TABLE chat_threads; DROP TABLE chat_projects; DROP TABLE chat_providers;",
  );
  prior.close();
  const migrated = new Store(file);
  assert.equal(migrated.settings().pause, true);
  const choice: ChatChoice = {
    providerId: randomUUID(),
    model: "a",
    mode: "chat",
    effort: "auto",
    host: base.host,
    protocol: "chat",
  };
  const id = randomUUID();
  migrated.putChatThread({
    id,
    choice,
    updated: 1,
    pinned: false,
    archived: false,
    title: "历史对话",
  });
  migrated.putChatTurn(id, {
    id: randomUUID(),
    input,
    time: 1,
    providerName: "网关",
    choice,
    status: "生成中",
    reply: "",
  });
  migrated.close();
  const { call, seen } = fixture(t, file);
  const old = await call({ op: "chatRead", id });
  assert.equal(old.turns[0].status, "已停止");
  assert.equal(seen.length, 0);
  assert.equal(
    readdirSync(dir).filter((name) => name.includes("backup-")).length,
    1,
  );
});

test("对话供应商目录限于根路径，价格匿名读取并按模型归一，拒绝重定向和异常响应", async (t) => {
  const { call, queue, seen, provider } = fixture(t);
  const choice = await provider({ token: randomUUID() });
  const data = {
    id: choice.providerId,
    host: choice.host,
    protocol: choice.protocol,
  };
  for (const catalogPath of [
    "//elsewhere/path",
    "https://elsewhere.test",
    "/../foo",
    "/a/./b",
    "/%2e%2e",
    "/models?key=test",
    "/models#key",
    "/a\\path",
  ]) {
    assert.equal(
      request.safeParse({ op: "chatModels", data: { ...data, catalogPath } })
        .success,
      false,
    );
  }
  for (const modelOptions of [
    [{ id: "unknown" }],
    [{ id: choice.model }, { id: choice.model }],
    [{ id: choice.model, host: "https://elsewhere.test" }],
    [{ id: choice.model, auth: "custom" }],
    [{ id: choice.model, inputPrice: -1 }],
  ]) {
    assert.equal(
      request.safeParse({
        op: "chatSaveProvider",
        data: { ...base, modelOptions },
      }).success,
      false,
    );
  }
  const url = "http://prices.test:8010/list";
  assert.equal(
    request.safeParse({ op: "chatPrices", url: "file:///prices.json" }).success,
    false,
  );
  assert.equal(
    request.safeParse({ op: "chatPrices", url, token: "no" }).success,
    false,
  );
  assert.equal(
    describeAction({ op: "chatPrices", url }, undefined, false),
    undefined,
  );
  queue.push(
    Response.json({ data: [{ id: choice.model }] }),
    Response.json({
      data: [
        { id: "model-A", input: 0, output: 1.5, secret: "ignored" },
        { id: "model-B", pricing: { prompt: "0.000001", completion: "2e-6" } },
        { id: "no-price", input: null, output: 5 },
        { id: "bad-price", input: -1, output: 1 },
      ],
    }),
    new Response(null, {
      status: 302,
      headers: { location: "https://other.test" },
    }),
    new Response("private"),
  );
  assert.deepEqual(
    await call({
      op: "chatModels",
      data: { ...data, catalogPath: "/gateway/catalog.json" },
    }),
    [choice.model],
  );
  assert.equal(seen[0].url, base.host + "/gateway/catalog.json");
  assert.ok(seen[0].headers.has("authorization"));
  assert.deepEqual(await call({ op: "chatPrices", url }), [
    { id: "model-A", inputPrice: 0, outputPrice: 1.5 },
    { id: "model-B", inputPrice: 1, outputPrice: 2 },
  ]);
  await assert.rejects(call({ op: "chatPrices", url }), /无法读取价格源/);
  await assert.rejects(call({ op: "chatPrices", url }), /必须返回 JSON/);
  assert.equal(seen.length, 4);
  for (const req of seen.slice(1)) {
    assert.equal(req.url, url);
    assert.equal([...req.headers].length, 0);
    assert.deepEqual(req.body, {});
  }
});

test("对话逐模型协议与认证用于实际发送和探测，禁用与项目限制由引擎兜底", async (t) => {
  const { call, seen, queue, provider, end } = fixture(t);
  const token = randomUUID();
  const options: ProviderInput["modelOptions"] = [
    {
      id: "model-A",
      name: "快速问答",
      protocol: "messages",
      auth: "bearer",
      inputPrice: 0.8,
    },
    { id: "model-B", disabled: true },
  ];
  const a = await provider({
    token,
    modelOptions: options,
    catalogPath: "/services",
    allowProjects: false,
  });
  const id = a.providerId;
  const projectId = await call({
    op: "chatProject",
    name: "本地项目",
    pinned: false,
  });
  const choice: ChatChoice = { ...a, protocol: "messages" };
  const p = (await call({ op: "chatProviders" }))[0];
  assert.ok(p.hasKey && p.preferred === a.model && p.allowProjects === false);
  assert.deepEqual(p.modelOptions, options);
  await assert.rejects(
    call({ op: "chatDefault", id, model: "model-B" }),
    /可用模型/,
  );
  await assert.rejects(
    call({ op: "chatSend", choice: { ...a, model: "model-B" }, input }),
    /重新选择/,
  );
  await assert.rejects(call({ op: "chatSend", choice: a, input }), /重新选择/);
  await assert.rejects(
    call({ op: "chatSend", choice, input, projectId }),
    /未允许项目/,
  );
  assert.equal(seen.length, 0);
  queue.push(
    Response.json({ content: [{ type: "text", text: "done" }] }),
    answer(),
    stream({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }),
  );
  const thread = await call({ op: "chatSend", choice, input });
  assert.equal((await end(thread)).status, "已完成");
  assert.equal(seen[0].url, base.host + "/messages");
  assert.ok(
    seen[0].headers.get("authorization") === "Bearer " + token &&
      !seen[0].headers.has("x-api-key"),
  );
  assert.equal(seen[0].body.model, "model-A");
  assert.ok(!JSON.stringify(seen[0].body).includes("快速问答"));
  await call({ op: "chatUpdate", id: thread, data: { projectId } });
  await assert.rejects(
    call({ op: "chatSend", id: thread, choice, input }),
    /未允许项目/,
  );
  const data = { id, host: a.host, protocol: a.protocol };
  assert.deepEqual(
    await call({ op: "chatTest", data, model: a.model, auth: "none" }),
    { streaming: false },
  );
  assert.ok(
    !seen[1].headers.has("authorization") && !seen[1].headers.has("x-api-key"),
  );
  assert.deepEqual(
    await call({ op: "chatTest", data, model: a.model, auth: "x-api-key" }),
    { streaming: true },
  );
  assert.ok(
    seen[2].headers.get("x-api-key") === token &&
      !seen[2].headers.has("authorization"),
  );
  assert.ok(!JSON.stringify(seen[2].body).includes(input.text));
  assert.equal((await call({ op: "chatRead", id: thread })).turns.length, 1);
  await call({
    op: "chatSaveProvider",
    data: {
      ...base,
      id,
      token: "",
      modelOptions: [{ id: "model-A", disabled: true }],
    },
  });
  const [updated] = await call({ op: "chatProviders" });
  assert.ok(!updated.hasKey && updated.preferred === "model-B");
  await call({
    op: "chatSaveProvider",
    data: {
      ...base,
      id,
      modelOptions: base.models.map((id) => ({ id, disabled: true })),
    },
  });
  assert.equal((await call({ op: "chatProviders" }))[0].preferred, undefined);
});

test("09c 审批中同名 Codex 工具只改输出结构，批准后仍不执行且旧选择失效",async(t)=>{
  const {engine,provider,call,end,host}=fixture(t);
  t.mock.method(host,"refresh",()=>{});
  const {messages,state}=mockCodex(t);
  const choice=await provider(local);
  const source=(await call({op:"chatCodexDirectory"})).entries.find(e=>e.kind==="MCP")!.key;
  await engine.handle({op:"pref",data:{codexItems:{[source]:"on"}}});
  const catalog={op:"chatCodexTools",source} as const;
  const {name,label,key}=(await call(catalog))[0];
  const tool={source,name,label,key};
  const id=await call({op:"chatSend",choice,input:{...input,tool}});
  for(let n=0;n<100;n++){
    const {review}=await call({op:"chatRead",id});
    if(!review){await tick();continue;}
    state.changedOutput=true;
    await call({op:"chatToolDecision",id,turnId:review.turnId,nonce:review.nonce,decision:"once"});
    assert.match((await end(id)).error!,/变化/);
    assert.notEqual((await call(catalog))[0].key,key);
    await assert.rejects(call({op:"chatToolManual",tool,confirmed:true,arguments:"{}"}),/重新选择/);
    assert.equal(messages.filter(m=>m.method==="mcpServer/tool/call").length,0);
    return;
  }
  assert.fail("未收到逐次确认");
});

test("对话本地 Codex 应用和 MCP 逐次审批、直接调用、只读限制及撤销", async (t) => {
  const { engine, provider, call, end, host } = fixture(t);
  t.mock.method(host, "refresh", () => {});
  const { messages, state } = mockCodex(t);
  const choice = await provider(local);
  const { entries } = await call({ op: "chatCodexDirectory" });
  const app = entries.find((x) => x.kind === "应用")!.key,
    mcp = entries.find((x) => x.kind === "MCP")!.key;
  await assert.rejects(call({ op: "chatCodexTools", source: app }), /启用/);
  await engine.handle({
    op: "pref",
    data: { codexItems: { [app]: "on", [mcp]: "on" } },
  });
  /** 仅携带渲染层可提交的引用。 */
  async function select(source: string, index = 0) {
    const tools = await call({ op: "chatCodexTools", source });
    assert.deepEqual(
      tools.map((t) => t.name),
      ["read", "write"],
    );
    const { name, label, key } = tools[index];
    return { source, name, label, key };
  }
  const manual = {
    op: "chatToolManual" as const,
    tool: await select(mcp, 1),
    arguments: '{"word":"demo"}',
    confirmed: true as const,
  };
  assert.equal(await call(manual), "OK demo write");
  const catalog = { op: "chatCodexTools" as const, source: mcp };
  const [, writeTool] = await call(catalog);
  await engine.handle({
    op: "pref",
    data: { codexToolRules: { [mcp]: { [writeTool.ruleKey]: "deny" } } },
  });
  assert.equal((await call(catalog)).length, 1);
  assert.equal((await call({ ...catalog, manage: true })).length, 2);
  await assert.rejects(call(manual), /重新选择/);
  await engine.handle({
    op: "pref",
    data: { codexToolRules: { [mcp]: { [writeTool.ruleKey]: "default" } } },
  });
  assert.equal((await call(catalog)).length, 2);
  await assert.rejects(
    call({ ...manual, arguments: '{"password":"private"}' }),
    /敏感/,
  );
  await engine.handle({ op: "pref", data: { codexReadOnly: { [mcp]: true } } });
  assert.deepEqual(
    (await call({ op: "chatCodexTools", source: mcp })).map((t) => t.name),
    ["read"],
  );
  await assert.rejects(call(manual), /重新选择/);
  const send = {
    op: "chatSend" as const,
    choice,
    input: { ...input, tool: await select(app) },
  };
  const id = await call(send);
  /** 等待异步模型请求进入审批阶段。 */
  async function pending() {
    for (let i = 0; i < 80; i++) {
      const { review } = await call({ op: "chatRead", id });
      if (review)
        return {
          op: "chatToolDecision" as const,
          id,
          nonce: review.nonce,
          turnId: review.turnId,
        };
      await tick();
    }
    throw Error("未收到工具审批");
  }
  const first = await pending();
  assert.equal((await call({ op:"chatRead",id,page:{} })).review?.nonce,first.nonce);
  assert.equal((await call({ op: "chatProgress", id }))?.activity, undefined);
  assert.equal(
    messages.filter((m) => m.method === "mcpServer/tool/call").length,
    1,
  );
  await assert.rejects(
    call({ ...first, nonce: randomUUID(), decision: "once" }),
    /失效/,
  );
  await call({ ...first, decision: "session" });
  const completed = await end(id);
  assert.equal(completed.status, "已完成");
  const permissions = () =>
    engine.handle({ op: "toolPermissions" }) as Promise<
      import("../../packages/protocol/src").ToolPermissions[]
    >;
  const permission = (await permissions()).find((p) => p.source === app)!;
  assert.equal(permission.probe?.failed, false);
  assert.deepEqual(permission.sessions, [{ thread: id, tools: 1 }]);
  assert(!JSON.stringify(permission).includes("arguments"));
  assert.deepEqual(completed.activity, ["已收到工具返回 · read"]);
  assert.equal(completed.toolActivity,0);
  assert.equal(state.toolResult, "OK codex_apps read");
  await assert.rejects(call({ ...first, decision: "once" }), /失效/);
  state.toolImages = [
    { type: "image", mimeType: "image/png", data: sampleBitmap },
  ];
  await call({ ...send, id });
  const screenshot = await end(id);
  assert.equal(screenshot.status, "已完成");
  assert.deepEqual(screenshot.activityImages, [sampleUrl]);
  assert.equal(state.toolResult, "OK codex_apps read");
  state.toolImages = [];
  /** 按实际执行帧计数，失败反馈和审批不应造成二次调用。 */
  const executions = () => messages.filter(m => m.method === "mcpServer/tool/call").length;
  assert.equal(executions(), 3);
  state.reportedFailure = true;
  await call({ ...send, id });
  const recovered = await end(id);
  assert.equal(recovered.status, "已完成", recovered.error);
  assert.equal(recovered.reply, "本机回复");
  assert.equal(recovered.operations?.[0]?.state, "failed");
  assert.match(recovered.operations![0].error!, /工具返回失败/);
  assert.doesNotMatch(JSON.stringify(recovered.activity), /OK codex_apps|demo/);
  assert.match(state.toolResult, /工具返回失败/);
  assert.equal(executions(), 4, "明确的失败回执不得引起自动重试");
  state.reportedFailure = false;
  await call({ op: "chatToolRevoke", source: app });
  assert.deepEqual((await permissions()).find((p) => p.source === app)?.sessions, []);
  await call({ ...send, id });
  await call({ ...(await pending()), decision: "deny" });
  assert.match((await end(id)).error!, /拒绝/);
  assert.equal(executions(), 4, "拒绝授权不能触发执行");
  const [readTool] = await call({ op: "chatCodexTools", source: app });
  await engine.handle({
    op: "pref",
    data: { codexToolRules: { [app]: { [readTool.ruleKey]: "ask" } } },
  });
  await call({ ...send, id });
  const ask = await pending();
  await assert.rejects(call({ ...ask, decision: "session" }), /逐次/);
  await call({ ...ask, decision: "once" });
  assert.equal((await end(id)).status, "已完成");
  await call({ ...send, id, input: { ...input, tool: await select(app, 1) } });
  const write = await pending();
  await assert.rejects(call({ ...write, decision: "session" }), /逐次/);
  await engine.handle({ op: "pref", data: { codexItems: { [app]: "off" } } });
  await assert.rejects(call({ ...write, decision: "once" }), /失效/);
  assert.equal(executions(), 5, "仅有逐次同意的调用可以执行");
});

test("阶段2 A20 A22 Codex 受控回放校验登录、唯一结束、首段中止和无用量", async (t) => {
  const { reviewAccount } = await import("../../apps/engine/src/codex/codex");
  const { reviewModel } = await import("../../apps/engine/src/models/model-api");
  const { state, messages } = mockCodex(t);
  const access = { host: codexHost, protocol: "codex" as const };
  const choice: ChatChoice = {
    ...access,
    model: "gpt-6.3-astra",
    mode: "chat",
    providerId: randomUUID(),
    effort: "auto",
  };
  const account = await reviewAccount(AbortSignal.timeout(5000));
  /** 只用合成 stdio 帧，永不连接本机 CLI。 */
  function turn(cancel = false) {
    const controller = new AbortController();
    return reviewModel(
      access,
      choice,
      account,
      "rules",
      "sample",
      controller.signal,
      () => {
        if (cancel) controller.abort();
      },
    );
  }
  state.reviewAccount = "test-B";
  await assert.rejects(turn(), /登录/);
  assert(!messages.some((m) => m.method === "turn/start"));
  state.reviewAccount = "test-A";
  assert.equal((await turn()).usage, null);
  await assert.rejects(turn(true));
  state.duplicateEnd = true;
  await assert.rejects(turn());
  assert(
    messages
      .filter((m) => m.method === "thread/start")
      .every((m) => JSON.stringify(m.params.dynamicTools) === "[]"),
  );
});

test("阶段2 A04 A22 同一 Codex 协议回放三个入口与按需讨论，不继承对话工具", async (t) => {
  const { engine, provider, host } = fixture(t);
  t.mock.method(host, "refresh", () => {});
  const { state, messages } = mockCodex(t);
  state.reviewReply = true;
  await engine.handle({ op: "pref", data: { alerts: false } });
  const choice = await provider({
    protocol: "codex",
    host: codexHost,
    models: ["gpt-6.3-astra"],
  });
  /** 测试只传入已知合成样本，业务入口沿用实际严格校验。 */
  async function issue<
    T extends import("../../packages/protocol/src").ReviewRequest,
  >(m: T) {
    return (await engine.handle(m)) as Result<T>;
  }
  const { name, instruction, fields } = (await issue({ op: "reviewList" }))
    .roles[0];
  const role = await issue({
    op: "reviewRole",
    base: 0,
    profile: { name, instruction, fields, choice },
  });
  for (const source of ["direct", "chat", "mr"] as const)
    for (const sample of ["分页缺陷", "折叠"] as const) {
      const id = randomUUID();
      await issue({
        op: "reviewDraft",
        id,
        data: {
          source,
          mode: "受控执行",
          target: { sample },
          offline: false,
          fields,
          goal: "核对分页",
          input: "",
          role: role.id,
          version: role.version,
        },
      });
      await issue({
        op: "reviewControl",
        action: "start",
        id,
        revision: 1,
        text: "",
      });
      let d = await issue({ op: "reviewRead", id });
      for (let i = 0; i < 9 && d.session.status === "待授权"; i++) {
        const revision = d.session.revision;
        const { preview } = await issue({
          op: "reviewPreview",
          id,
          revision,
          exclude: [],
        });
        await issue({
          op: "reviewDecision",
          id,
          revision,
          approve: true,
          preview,
        });
        d = await issue({ op: "reviewRead", id });
      }
      assert.equal(d.session.status, "待复核");
      assert.equal(d.session.trace.includes("discussion"), sample === "折叠");
      assert.equal(
        d.session.answer?.issues.length,
        sample === "分页缺陷" ? 1 : 0,
      );
    }
  assert(
    !messages.some(
      (x) =>
        x.method === "thread/inject_items" || x.method === "item/tool/call",
    ),
  );
});

test("阶段3 A07 A09 A23 Codex 技能快照、独立核验、参数和账号漂移，MCP 与应用结果不直回", async (t) => {
  const { engine, host, provider, call } = fixture(t);
  t.mock.method(host, "refresh", () => {});
  const { state, messages } = mockCodex(t);
  state.reviewReply = true;
  const folder = fs.realpathSync(
    mkdtempSync(join(tmpdir(), "orbit-codex-cap-")),
  );
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  state.skillPath = join(folder, "SKILL.md");
  fs.writeFileSync(
    state.skillPath,
    "---\nname: example-42\ndescription: 示例\n---\n检查分页",
  );
  const choice = await provider({
    protocol: "codex",
    host: codexHost,
    models: ["gpt-6.3-astra"],
  });
  const { entries } = await call({ op: "chatCodexDirectory" });
  const [plugin, skill] = entries;
  const sources = ["MCP", "应用"].map(
    (k) => entries.find((e) => e.kind === k)!.key,
  );
  await engine.handle({
    op: "pref",
    data: {
      alerts: false,
      codexItems: Object.fromEntries(sources.map((k) => [k, "on" as const])),
    },
  });
  /** 主进程附加字段不能经协议直接提交。 */
  async function issue<
    T extends
      | import("../../packages/protocol/src").ReviewRequest
      | import("../../packages/protocol/src").CapabilityRequest,
  >(m: T, path?: string) {
    return (await engine.handle(m, path)) as Result<T>;
  }
  const scan = await issue({
    op: "capPreview",
    from: { kind: "codex", key: skill.key },
  });
  const c = await issue({ op: "capInstall", ticket: scan!.ticket });
  assert.equal(c.source, "Codex");
  assert(!JSON.stringify(c).includes(folder));
  await engine.handle({
    op: "pref",
    data: {
      codexItems: {
        [plugin.key]: "off",
        ...Object.fromEntries(sources.map((k) => [k, "on" as const])),
      },
    },
  });
  assert(
    (await issue({ op: "capIndex" })).skills.find((x) => x.id === c.id)
      ?.disabled,
  );
  const { name, instruction, fields } = (await issue({ op: "reviewList" }))
    .roles[0];
  const r = await issue({
    op: "reviewRole",
    base: 0,
    profile: { name, instruction, fields, choice, readers: ["external"] },
  });
  /** 启动独立任务，即便来自对话也没有会话许可。 */
  async function start(key: string, args: Record<string, string | number>) {
    const id = randomUUID();
    await issue({
      op: "reviewDraft",
      id,
      data: {
        source: "chat",
        role: r.id,
        version: r.version,
        fields,
        target: { sample: "正常" },
        mode: "受控执行",
        goal: "检查",
        input: "",
        offline: false,
        extra: { kind: "external", key, args },
      },
    });
    await issue({
      op: "reviewControl",
      action: "start",
      id,
      revision: 1,
      text: "",
    });
    /** 每个动作都通过新的预览票据。 */
    async function step(block = false, approve = true) {
      const {
        session: { revision },
      } = await issue({ op: "reviewRead", id });
      const view = await issue({
        op: "reviewPreview",
        id,
        revision,
        exclude: block ? ["external"] : [],
      });
      await issue({
        op: "reviewDecision",
        id,
        revision,
        preview: view.preview,
        approve,
      });
      return (await issue({ op: "reviewRead", id })).session;
    }
    return { id, step };
  }
  for (const source of sources) {
    const probe = { op: "capProbe" as const, source };
    state.strictRead = false;
    assert.match((await issue(probe))[0].reason, /参数/);
    state.strictRead = true;
    const [read, write] = await issue(probe);
    assert(write.reason);
    assert.equal(read.reason, "");
    const { key, label, name } = read,
      tool = { key, source, label, name },
      proof = "合成只读账号审查记录";
    await assert.rejects(start(key, { word: "x" }), /独立核验/);
    const grant = { op: "capTrust" as const, tool, proof };
    await assert.rejects(issue(grant), /本机/);
    await issue(grant, "confirmed:" + key);
    await assert.rejects(start(key, { word: 1 }), /参数/);
    await assert.rejects(start(key, { word: "x", extra: "bad" }), /参数/);
    const q = await start(key, { word: "target" });
    for (let i = 0; i < 4; i++) await q.step();
    state.reviewAccount = "changed";
    await assert.rejects(q.step(), /变化/);
    state.reviewAccount = "test-A";
    state.strictRead = false;
    await assert.rejects(q.step(), /变化/);
    state.strictRead = true;
    const before = messages.filter((m) => m.method === "turn/start").length;
    const local = await q.step();
    assert.match(local.proofs.at(-1)?.items[0].text ?? "", /^OK /);
    assert.equal(
      messages.filter((m) => m.method === "turn/start").length,
      before,
    );
    await q.step(true);
    assert.equal((await q.step()).status, "待复核");
    const again = await start(key, { word: "target" });
    for (let i = 0; i < 4; i++) await again.step();
    assert.equal((await again.step(false, false)).status, "已暂停");
    await issue({ op: "capRevoke", key });
    await assert.rejects(start(key, { word: "x" }), /撤销/);
  }
  const calls = messages.filter((m) => m.method === "mcpServer/tool/call");
  assert.equal(calls.length, 2);
  assert(
    calls.every(
      (x) =>
        x.params.tool === "read" &&
        JSON.stringify(x.params.arguments) === '{"word":"target"}',
    ),
  );
  assert(
    !JSON.stringify(messages.filter((m) => m.method === "turn/start")).match(
      /OK demo|OK codex_apps/,
    ),
  );
});

/** 临时项目含同名文件和项目外材料，不读取本机开发目录。 */
function projectFixture(t: TestContext, separateData = false) {
  const root = fs.realpathSync(mkdtempSync(join(tmpdir(), "orbit-sources-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = join(root, "前端"),
    second = join(root, "设计稿");
  fs.mkdirSync(join(first, "src"), { recursive: true });
  fs.mkdirSync(second);
  fs.writeFileSync(join(first, "src", "示例.ts"), "选中版本");
  fs.writeFileSync(join(second, "示例.ts"), "另一个版本");
  if (separateData) fs.mkdirSync(join(root, "data"));
  const f = fixture(t, join(root, separateData ? "data" : "", "temp.sqlite"));
  const draft = randomUUID();
  /** 通过引擎的原生选择通道一次添加多个目录。 */
  async function create() {
    const folders = await f.call(
      { op: "chatFolderPick", draft, single: false },
      [first, second],
    );
    const selected = folders.map((x) => x.id);
    const projectId = await f.call({
      op: "chatProject",
      name: "合成项目",
      pinned: false,
      folders: { draft, previous: [], selected },
    });
    return { projectId, selected };
  }
  return { ...f, first, second, draft, root, create };
}


/** 原生线程和项目测试必须使用引擎生成的独立账号目录。 */
async function managedProjectChoice(
  f: ReturnType<typeof projectFixture>,
  state: ReturnType<typeof mockCodex>["state"],
) {
  const homeKey = randomUUID(),
    codexAuthId = randomUUID();
  state.projectHome = join(f.db.codexRoot(), homeKey);
  fs.mkdirSync(state.projectHome, { recursive: true });
  state.identities.set(state.projectHome, "account");
  state.reviewAccount = "test@example.invalid";
  f.db.putCodexAccount({
    id: codexAuthId,
    name: "项目",
    homeKey,
    source: "managed",
    status: "已登录",
    checkedAt: 1,
    createdAt: 1,
    displayEmail: "t***",
    plan: "plus",
    identityKey: codexIdentity({
      userId: "account",
      workspaceRouting: { chatgptAccountId: "demo" },
    }),
  });
  return { ...(await f.provider({ ...local, codexAuthId })), codexAuthId };
}

/** 独立数据目录与合成账号模拟主进程的私有确认通道。 */
async function readFixture(t: TestContext) {
  const { state, messages } = mockCodex(t);
  const f = projectFixture(t, true);
  const choice = await managedProjectChoice(f, state);
  const { projectId, selected } = await f.create();
  const selection = {
    op: "chatAccessSet" as const,
    projectId,
    choice,
    folderId: selected[0],
  };
  /** 确认前必须先取只在主进程可见的同一次预览票据。 */
  async function authorize(id?: string, version?: string, folderId = selected[0]) {
    const cmd = { ...selection, id, version, folderId };
    const { ticket } = (await f.engine.handle(cmd, "preview")) as { ticket: string };
    return (await f.engine.handle(cmd, "accept:" + ticket)) as ChatReadAccess;
  }
  /** 只有主进程能识别项目专用发送。 */
  async function send(g: ChatReadAccess, text: string, queueAfter?: string) {
    return (await f.engine.handle(
      {
        op: "chatProjectSend",
        id: g.id,
        projectId,
        choice,
        version: g.version,
        input: { text, files: [] },
        queueAfter,
      },
      "desktop",
    )) as string;
  }
  return { ...f, selection, authorize, send, projectId, choice, selected, state, messages };
}

test(
  "项目只读 · 目录逐次确认，禁止伪造授权、跨会话和越过普通入口",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const {
      call,
      engine,
      selection,
      authorize,
      send,
      projectId,
      choice,
      first,
      root,
      db,
      selected,
      end,
    } = await readFixture(t);
    assert.equal(request.safeParse({ ...selection, cwd: first }).success, false);
    await assert.rejects(call(selection), /桌面主窗口/);
    await assert.rejects(
      engine.handle({ ...selection, folderId: randomUUID() }, "preview"),
      /有效源文件夹/,
    );
    const preview = (await engine.handle(selection, "preview")) as {
      ticket: string;
      detail: string;
    };
    assert.match(preview.detail, /t\*\*\*@example.invalid/);
    assert.ok(preview.detail.includes(first));
    assert.equal(await engine.handle(selection, "cancel:" + preview.ticket), null);
    await assert.rejects(engine.handle(selection, "accept:" + preview.ticket), /失效/);
    assert.deepEqual((await call({ op: "chatList" })).threads, []);
    const g = await authorize();
    assert.equal(g.files, 1);
    const cmd = {
      op: "chatProjectSend" as const,
      projectId,
      choice,
      input,
      version: g.version,
    };
    assert.equal(
      request.safeParse({ ...cmd, input: { ...input, codexMode: "other" } }).success,
      false,
    );
    await assert.rejects(call(cmd), /桌面主窗口/);
    await assert.rejects(call({ op: "chatSend", input, choice, projectId }), /只读|授权/);
    const id = await send(g, "project-one");
    await assert.rejects(send(g, "重放"), /失效/);
    const turn = await end(id);
    assert.equal(turn.status, "已完成", turn.error);
    assert.equal(turn.snapshot?.files, 1);
    assert.ok(!JSON.stringify(db.chatThread(id)).includes(root));
    assert.ok(!JSON.stringify(turn).includes(g.version));
    const changed = await authorize(id, g.version, selected[1]);
    assert.notEqual(changed.segment, g.segment);
    await assert.rejects(send({ ...g, id }, "stale"), /失效/);
    await assert.rejects(
      call({ op: "chatAccessRevoke", id, projectId, version: g.version }),
      /失效/,
    );
    await call({ op: "chatAccessRevoke", id, projectId, version: changed.version });
    assert.equal((await call({ op: "chatList" })).readAccess, undefined);
    assert.equal(
      fs.readdirSync(join(root, "data")).filter((x) => x.startsWith("orbit-read-")).length,
      0,
    );
  },
);

test(
  "项目只读 · 旧会话分段，关窗重授才可恢复，分支只继承定位，切回普通不携带项目历史",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const {
      call,
      engine,
      authorize,
      send,
      projectId,
      choice,
      state,
      messages,
      end,
      db,
      provider,
      queue,
      seen,
    } = await readFixture(t);
    const id = await call({
      op: "chatSend",
      choice,
      projectId,
      input: { text: "PLAIN_OLD", files: [] },
    });
    const old = await end(id);
    assert.equal(old.segment, undefined);
    const first = await authorize(id);
    state.events = [
      {
        method: "item/completed",
        params: {
          item: {
            id: "cmd",
            type: "commandExecution",
            command: "cat example",
            status: "completed",
            exitCode: 0,
          },
        },
      },
    ];
    await send(first, "READ_ONLY");
    const turn = await end(id);
    assert.equal(turn.status, "已完成", turn.error);
    assert.notEqual(
      db.latestNativeBinding(id)?.binding.threadId,
      db.latestNativeBinding(id, first.segment)?.binding.threadId,
    );
    const start = messages.findLast((m) => m.method === "thread/start")!.params;
    assert.equal(start.approvalPolicy, "never");
    assert.equal(start.isolatedDynamicTools, false);
    assert.match(String(start.developerInstructions), /项目只读快照/);
    assert.ok(!String(start.developerInstructions).includes("禁止访问本机文件系统"));
    assert.equal(
      messages.some((m) => m.method === "thread/inject_items"),
      false,
    );
    engine.releaseProjectAccess();
    assert.ok(!fs.existsSync(String(start.cwd)));
    await assert.rejects(send(first, "closed"), /失效/);
    await assert.rejects(call({ op: "chatSend", id, choice, input }), /授权|只读/);
    const g = await authorize(id);
    assert.equal(g.segment, first.segment);
    await send(g, "READ_TWO");
    const second = await end(id);
    assert.equal(second.status, "已完成", second.error);
    const resumed = messages.findLast((m) => m.method === "thread/resume")!.params;
    assert.notEqual(resumed.permissions, start.permissions);
    assert.notEqual(resumed.cwd, start.cwd);
    const branch = await call({ op: "chatFork", id, turnId: turn.id, before: false });
    await assert.rejects(send({ ...g, id: branch }, "fork"), /失效/);
    await send(await authorize(branch), "FORK_ONLY");
    const forked = await end(branch);
    assert.equal(forked.status, "已完成", forked.error);
    assert.equal(
      messages.findLast((m) => m.method === "thread/fork")!.params.lastTurnId,
      db.nativeBinding(id, turn.id)?.turnId,
    );
    await call({ op: "chatAccessRevoke", id, projectId, version: g.version });
    const http = await provider({ name: "HTTP" });
    queue.push(answer());
    await call({ op: "chatSend", id, choice: http, input });
    assert.equal((await end(id)).status, "已完成");
    assert.doesNotMatch(JSON.stringify(seen), /READ_ONLY|READ_TWO|PLAIN_OLD|FORK_ONLY/);
    assert.equal((await call({ op: "chatRead", id })).turns.length, 4);
  },
);

test(
  "项目只读 · 同名权限、配置漂移、身份或规则不符均在模型请求前停止",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const { call, authorize, send, state, messages, end, root } = await readFixture(t);
    state.projectConflict = true;
    await assert.rejects(authorize(), /未确认/);
    assert.equal(
      fs.readdirSync(join(root, "data")).filter((x) => x.startsWith("orbit-read-")).length,
      0,
    );
    state.projectConflict = false;
    state.truncateGuides = true;
    await assert.rejects(authorize(), /未确认/);
    state.truncateGuides = false;
    const first = await authorize();
    state.extraSource = true;
    const id = await send(first, "规则不符");
    const a = await end(id);
    assert.equal(a.status, "失败");
    assert.match(a.error!, /未确认/);
    assert.equal((await call({ op: "chatList" })).readAccess, undefined);
    await assert.rejects(send({ ...first, id }, "stale"), /失效/);
    state.extraSource = false;
    const g = await authorize(id);
    state.configDrift = true;
    await send(g, "层变动");
    const b = await end(id);
    assert.equal(b.status, "失败");
    assert.match(b.error!, /未确认/);
    state.configDrift = false;
    const h = await authorize(id);
    state.identities.set(state.projectHome, "changed");
    await send(h, "账号改变");
    const c = await end(id);
    assert.equal(c.status, "失败");
    assert.match(c.error!, /账号|认证/);
    assert.equal((await call({ op: "chatList" })).readAccess, undefined);
    assert.equal(
      messages.some((m) => m.method === "turn/start"),
      false,
    );
    await call({ op: "chatUpdate", id, data: { archived: true } });
    assert.equal((await call({ op: "chatList" })).readAccess, undefined);
  },
);

test(
  "项目只读 · 计划保留只读，意外提权和线程设置漂移都不放行",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const { call, engine, projectId, choice, authorize, send, state, messages, end } =
      await readFixture(t);
    const first = await authorize();
    const id = (await engine.handle(
      {
        op: "chatProjectSend",
        projectId,
        version: first.version,
        choice: { ...choice, mode: "plan" },
        input: { ...input, codexMode: "plan" },
      },
      "desktop",
    )) as string;
    const plan = await end(id);
    assert.equal(plan.status, "已完成", plan.error);
    assert.deepEqual(plan.snapshot?.folderId, first.folderId);
    assert.match(
      String(
        messages.findLast((m) => m.method === "thread/start")!.params.developerInstructions,
      ),
      /计划模式/,
    );
    state.permissionRequest = true;
    await send({ ...first, id }, "意外提权");
    const rejected = await end(id);
    assert.equal(rejected.status, "失败");
    assert.match(rejected.error!, /权限申请/);
    assert.equal((await call({ op: "chatList" })).readAccess, undefined);
    assert.ok((await call({ op: "chatRead", id })).thread.snapshot);
    assert.ok(!messages.some((m) => m.method === undefined));
    state.permissionRequest = false;
    state.events = [
      {
        method: "thread/settings/updated",
        params: { threadSettings: { approvalPolicy: "on-request" } },
      },
    ];
    await send(await authorize(id), "错误的模式");
    const drift = await end(id);
    assert.equal(drift.status, "失败");
    assert.match(drift.error!, /权限已变化/);
    assert.equal((await call({ op: "chatList" })).readAccess, undefined);
  },
);

test(
  "项目只读 · 目录改名排序不变更授权，解绑、移动与关闭后的项目删除封存旧段",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const { call, engine, authorize, send, projectId, selected, end, db, choice } =
      await readFixture(t);
    const g = await authorize(undefined, undefined, selected[1]);
    const id = await send(g, "选中第二个目录");
    assert.equal((await end(id)).snapshot?.folderId, selected[1]);
    await call({
      op: "chatProject",
      id: projectId,
      name: "改名",
      pinned: false,
      folders: {
        draft: randomUUID(),
        previous: selected,
        selected,
        previousPrimary: selected[0],
        primary: selected[1],
      },
    });
    assert.equal((await call({ op: "chatList" })).readAccess![0].version, g.version);
    await call({
      op: "chatProject",
      id: projectId,
      name: "改名",
      pinned: false,
      folders: {
        draft: randomUUID(),
        previous: selected,
        selected: [selected[0]],
        previousPrimary: selected[1],
        primary: selected[0],
      },
    });
    await assert.rejects(send({ ...g, id }, "解绑"), /失效/);
    assert.equal(db.chatThread(id).snapshot, undefined);
    const second = await authorize(id);
    await call({ op: "chatUpdate", id, data: { projectId: null } });
    await assert.rejects(send(second, "移动"), /失效/);
    await call({ op: "chatUpdate", id, data: { projectId } });
    const h = await authorize(id);
    await send(h, "关窗");
    await end(id);
    engine.releaseProjectAccess();
    await call({ op: "chatRemoveProject", id: projectId });
    assert.equal(db.chatThread(id).snapshot, undefined);
    assert.notEqual(db.chatThread(id).segment, h.segment);
    await call({ op: "chatSend", id, choice, input });
    assert.equal((await end(id)).status, "已完成");
  },
);

test(
  "项目只读 · 快照更新后使用新段，损坏的权限信息禁止自动重放",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const { call, engine, authorize, send, first, db, end, messages, choice, projectId } =
      await readFixture(t);
    const g = await authorize();
    const id = await send(g, "第一段");
    const turn = await end(id);
    engine.releaseProjectAccess();
    fs.writeFileSync(join(first, "src", "示例.ts"), "updated");
    const next = await authorize(id);
    assert.notEqual(next.segment, g.segment);
    await send(next, "第二段");
    await end(id);
    assert.equal(messages.filter((m) => m.method === "thread/start").length, 2);
    assert.ok(!messages.some((m) => m.method === "thread/inject_items"));
    await call({ op: "chatAccessRevoke", id, projectId, version: next.version });
    db.putChatTurn(id, { ...turn, segment: undefined });
    await assert.rejects(call({ op: "chatSend", id, choice, input }), /权限信息异常/);
  },
);

test(
  "项目只读 · 生成中撤销立即停止，已排队消息不自动降权发送",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const { call, authorize, send, state, messages, end, projectId } = await readFixture(t);
    state.hold = true;
    const g = await authorize();
    const id = await send(g, "处理");
    const turnId = (await call({ op: "chatRead", id })).turns[0].id;
    await send({ ...g, id }, "排队", turnId);
    await assert.rejects(authorize(id, g.version), /生成|排队/);
    await call({ op: "chatAccessRevoke", id, projectId, version: g.version });
    assert.equal((await end(id)).status, "已停止");
    const view = await call({ op: "chatRead", id });
    assert.ok(view.queue?.paused);
    const before = messages.length;
    const item = view.queue!.items[0].id;
    await assert.rejects(call({ op: "chatQueue", id, action: "resume", item, version:view.queue!.version }), /撤销/);
    assert.ok((await call({ op: "chatRead", id })).queue?.paused);
    const taken = await call({ op: "chatQueueTake", id, item,version:view.queue!.version });
    assert.deepEqual(taken.input, { text: "排队", files: [] });
    assert.ok(!("version" in taken));
    assert.ok((await call({op:"chatRead",id})).queue?.paused);
    await call({op:"chatQueue",id,item,action:"remove",version:taken.queueVersion});
    assert.ok(!(await call({ op: "chatRead", id })).queue);
    assert.equal(messages.length, before);
  },
);

test("项目管理 · 主目录影响选择顺序，保存时核对归属、旧版本与失效目录", async t=>{
  const {call,create,first,second,db,provider,queue,end}=projectFixture(t);
  const {projectId,selected}=await create();
  const detail=await call({op:"chatProjectDetail",id:projectId});
  assert.equal(detail.project.primaryFolderId,selected[0]);
  assert.equal(detail.instructions.revision,0);
  assert.match(detail.scope,/^[0-9a-f]{64}$/);
  const save={op:"chatProject" as const,id:projectId,name:"合成项目",pinned:false,
    folders:{draft:randomUUID(),previous:selected,selected,previousPrimary:selected[0],primary:selected[1]}};
  await call(save);
  assert.equal(db.chatProjects()[0].primaryFolderId,selected[1]);
  const hits=await call({op:"chatFolderFiles",projectId,query:"示例"});
  assert.equal((await call({op:"chatFolderRead",projectId,ticket:hits.items[0].ticket})).folderId,selected[1]);
  await assert.rejects(call(save),/主目录已变化/);
  await assert.rejects(call({...save,folders:{...save.folders,previousPrimary:selected[1],primary:randomUUID()}}),/主目录必须属于/);
  const preview=await call({op:"chatFolderRead",projectId,ticket:hits.items[0].ticket});
  fs.renameSync(second,second+"-旧");
  fs.mkdirSync(second);
  const after=await call({op:"chatProjectDetail",id:projectId});
  assert.equal(after.project.primaryFolderId,selected[1],"失效后不代选");
  assert(!after.project.folders[1].available);
  const choice=await provider();
  const send={op:"chatSend" as const,projectId,choice,input:{text:"请阅读",files:[{
    type:"text" as const,name:preview.name,folderId:preview.folderId,data:new TextDecoder().decode(preview.bytes),slot:1,chip:true as const
  }]}};
  await assert.rejects(call(send),/文件夹已失效/);
  const query=await call({op:"chatFolderFiles",projectId,query:"示例"});
  assert.equal(query.items.length,1);
  await call({...save,folders:{...save.folders,previousPrimary:selected[1],primary:null,selected:[selected[0]]}});
  assert.equal((await call({op:"chatProjectDetail",id:projectId})).project.primaryFolderId,null);
  assert.equal(fs.readFileSync(join(first,"src","示例.ts"),"utf8"),"选中版本");
  queue.push(answer());
  const thread=await call({op:"chatSend",projectId,choice,input});
  assert.equal((await end(thread)).status,"已完成");
});

test("项目管理 · 项目全文搜索与会话状态隔离，移动只影响一条且忙碌队列禁止破坏性操作",async t=>{
  const {call,provider,queue,db,end}=fixture(t);
  const a=await call({op:"chatProject",name:"甲",pinned:false}),
    b=await call({op:"chatProject",name:"乙",pinned:false});
  const choice=await provider(),send={op:"chatSend" as const,choice,input};
  queue.push(answer("甲独有的回答"),answer("乙独有的回答"));
  const first=await call({...send,projectId:a});const turn=await end(first);
  const second=await call({...send,projectId:b});await end(second);
  assert.deepEqual(await call({op:"chatSearch",query:input.text,projectId:a}),[first]);
  assert.deepEqual(await call({op:"chatSearch",query:"乙独有",projectId:a}),[]);
  assert.equal((await call({op:"chatSearch",query:input.text})).length,2);
  const beforeBranch=await call({op:"chatProjectDetail",id:a});
  const branch=await call({op:"chatFork",id:first,turnId:turn.id,before:false});
  await assert.rejects(call({op:"chatArchiveProject",id:a,stamp:beforeBranch.archiveStamp}),/会话已变化/);
  await assert.rejects(call({op:"chatRemoveProject",id:a,stamp:beforeBranch.removeStamp}),/范围已变化/);
  await assert.rejects(call({op:"chatDelete",id:first,expected:{title:input.text,turns:1,attachments:0,branches:0}}),/分支已变化/);
  await call({op:"chatUpdate",id:first,data:{pinned:true}});
  queue.push(new Response(new ReadableStream()));
  const running=await call({...send,projectId:a});
  const queueAfter=db.chatTurns(running)[0].id;
  await call({...send,id:running,projectId:undefined,queueAfter});
  const list=await call({op:"chatList"});
  assert.equal(list.meta.find(t=>t.id===running)?.queued,1);
  assert.equal(list.meta.find(t=>t.id===running)?.status,"生成中");
  await assert.rejects(call({op:"chatArchiveProject",id:a}),/停止/);
  await assert.rejects(call({op:"chatRemoveProject",id:a}),/停止/);
  await assert.rejects(call({op:"chatUpdate",id:running,data:{projectId:b}}),/停止/);
  assert(!db.chatThread(first).archived&&db.chatThread(first).pinned);
  await call({op:"chatStop",id:running,turnId:queueAfter});
  const queued=(await call({op:"chatRead",id:running})).queue!.items[0];
  await assert.rejects(call({op:"chatArchiveProject",id:a}),/排队/);
  await assert.rejects(call({op:"chatUpdate",id:running,data:{projectId:b}}),/排队/);
  await assert.rejects(call({op:"chatDelete",id:running}),/排队/);
  await call({op:"chatQueue",id:running,item:queued.id,version:(await call({op:"chatRead",id:running})).queue!.version,action:"remove"});
  await call({op:"chatUpdate",id:first,data:{projectId:b}});
  assert.equal(db.chatThread(branch).projectId,a);
  await call({op:"chatArchiveProject",id:a});
  assert(db.chatThread(branch).archived&&!db.chatThread(branch).pinned);
  assert(!db.chatThread(first).archived);
  await call({op:"chatDelete",id:first});
  assert(db.chatTurns(branch).length);
  await call({op:"chatUpdate",id:branch,data:{archived:false}});
  assert(!db.chatThread(branch).archived);
  await call({op:"chatRemoveProject",id:a});
  assert.equal(db.chatThread(branch).projectId,undefined);
});

test("项目管理 · 正文、附件及合并换机演练独立，统计不重复，取消不落原库",async t=>{
  const {call,create,db,provider,queue,end,root}=projectFixture(t);
  const {projectId}=await create();
  const choice=await provider();
  await call({op:"chatSaveProjectInstructions",id:projectId,revision:0,text:"不得自动迁移的项目指令"});
  queue.push(answer("完整回复"));
  const thread=await call({op:"chatSend",projectId,choice,input:{text:"独立消息正文",files:[{name:"附件.txt",type:"text",data:"单独附件副本"}]}});
  await end(thread);
  const rows=db.assets.read(db).rows;
  const raw=new DatabaseSync(join(root,"temp.sqlite"),{readOnly:true});
  try {
    const sum=["chat_projects","chat_threads","chat_turns"].reduce((n,table)=>n+Number(raw.prepare("SELECT coalesce(sum(length(CAST(data AS BLOB))),0) b FROM "+table).get()!.b),0);
    const grouped=rows.filter(x=>x.category==="chat"||x.category==="files"||["项目指令","项目源文件夹绑定"].includes(x.name));
    assert.equal(grouped.reduce((n,x)=>n+x.bytes,0),sum);
    assert.equal(grouped.find(x=>x.category==="files")?.count,1);
  }finally{raw.close()}
  for(const selected of [["chat"],["files"],["chat","files"]] as ("chat"|"files")[][]){
    const target=new Store(":memory:"),desk=new RestoreDesk(target);
    try{
      const pack=capturePortable(db,selected,"1.0.0",1);
      assert(!JSON.stringify(pack).includes("不得自动迁移的项目指令")&&!JSON.stringify(pack).includes(root));
      assert.equal(JSON.stringify(pack).includes("独立消息正文"),selected.includes("chat"));
      assert.equal(JSON.stringify(pack).includes("单独附件副本"),selected.includes("files"));
      const preview=desk.inspect(pack);
      assert.deepEqual(preview.lines.filter(x=>x.action==="只读").map(x=>x.category),selected);
      assert.equal(target.archiveIds().length,0);
      desk.clear(preview.ticket);
      assert.throws(()=>desk.apply(preview.ticket),/失效/);
      assert.equal(target.archiveIds().length,0);
      desk.apply(desk.inspect(pack).ticket);
      assert(target.archiveIds().length>0);
      assert.equal(target.chatProjects().length+target.chatThreads().length,0);
    }finally{desk.clear();target.close()}
  }
});

test("项目管理 · 手写指令和记忆只显式引用，修改、撤销、跨项目及删除后拦截旧版本",async t=>{
  const {call,engine,db,seen,queue,end,provider}=fixture(t);
  const a=await call({op:"chatProject",name:"甲",pinned:false}),
    b=await call({op:"chatProject",name:"乙",pinned:false});
  const choice=await provider();
  const detail=await call({op:"chatProjectDetail",id:a});
  const rule="甲项目独占指令：只按明确验收条件";
  const first=await call({op:"chatSaveProjectInstructions",id:a,revision:0,text:rule});
  assert.equal(first.revision,1);
  await call({op:"chatProject",id:a,name:"甲新名称",pinned:true});
  assert.equal((await call({op:"chatProjectDetail",id:a})).instructions.text,rule);
  queue.push(answer());
  const thread=await call({op:"chatSend",projectId:a,choice,input});
  await end(thread);
  assert(!JSON.stringify(seen).includes(rule),"不能自动把指令带给模型");
  // 即使同名项目也只按项目编号提供显式引用。
  for(const projectId of [undefined,b])assert.equal((await call({op:"chatMentions",category:"项目指令",projectId,query:""})).items.length,0);
  const {items}=await call({op:"chatMentions",category:"项目指令",projectId:a,query:""});
  assert.equal(items.length,1);
  const ref=await call({op:"chatMentionRead",projectId:a,source:items[0].source});
  assert.match(ref.data,/甲项目独占指令/);
  await assert.rejects(call({op:"chatMentionRead",projectId:b,source:items[0].source}),/不属于/);
  const m=await engine.handle({op:"memoryPropose",data:{scope:detail.scope,topic:"本项目事实",text:"项目独占记忆",origin:"本人确认测试",kind:"事实",expires:null,hard:false}}) as import("../../packages/protocol/src").MemoryItem;
  assert.equal((await call({op:"chatMentions",category:"记忆",projectId:a,query:"本项目事实"})).items.length,0);
  await engine.handle({op:"memoryChange",id:m.id,revision:m.revision,action:"确认"});
  const mem=(await call({op:"chatMentions",category:"记忆",projectId:a,query:"本项目事实"})).items[0];
  assert.equal((await call({op:"chatMentions",category:"记忆",projectId:b,query:"本项目事实"})).items.length,0);
  const memFile=await call({op:"chatMentionRead",projectId:a,source:mem.source});
  queue.push(answer("已选材料"));
  const readInput={text:"使用选中的资料",files:[ref,memFile]};
  await call({op:"chatSend",id:thread,choice,input:readInput});await end(thread);
  assert.match(JSON.stringify(seen.at(-1)!.body),/甲项目独占指令/);
  assert.match(JSON.stringify(seen.at(-1)!.body),/项目独占记忆/);
  const index=await call({op:"chatResourceIndex"});
  assert.equal(index.references.length,2);
  assert(index.references.every(x=>x.status==="可重新选择"));
  assert(!JSON.stringify(index).includes(rule));
  assert(!JSON.stringify(index).includes("项目独占记忆"));
  await call({op:"chatSaveProjectInstructions",id:a,revision:1,text:"新版本指令"});
  await assert.rejects(call({op:"chatSaveProjectInstructions",id:a,revision:1,text:"覆盖旧版"}),/已变化/);
  await engine.handle({op:"memoryChange",id:m.id,revision:2,action:"撤销"});
  const outdated=await call({op:"chatResourceIndex"});
  assert(outdated.references.every(x=>x.status==="需重新选择"));
  for(const file of [ref,memFile])await assert.rejects(call({op:"chatSend",id:thread,choice,input:{text:"旧资料",files:[file]}}),/引用/);
  const assets=db.assets.read(db).rows;
  assert(assets.some(x=>x.name==="项目指令"&&x.bytes>0&&!x.category));
  const ordinaryBackup=JSON.stringify(capturePortable(db,["chat"],"1.0.0",1));
  const attachments=JSON.stringify(capturePortable(db,["files"],"1.0.0",1));
  assert(!ordinaryBackup.includes("新版本指令")&&!ordinaryBackup.includes(rule));
  assert(attachments.includes(rule)&&!attachments.includes("新版本指令"),"仅选中并发送过的附件副本可单独备份");
  await call({op:"chatRemoveProject",id:a});
  assert.equal(db.chatThread(thread).projectId,undefined);
  assert.equal(db.chatTurns(thread)[1].input.files.length,2);
  const newA=await call({op:"chatProject",name:"甲新名称",pinned:false});
  assert.equal((await call({op:"chatProjectDetail",id:newA})).instructions.revision,0);
  assert.equal((await call({op:"chatMentions",category:"记忆",projectId:newA,query:"本项目事实"})).items.length,0);
});

test("对话源文件夹 · 草稿、项目绑定、置顶、改名与撤销只接受原生选择", async (t) => {
  const { call, first, draft, create } = projectFixture(t);
  const pick = { op: "chatFolderPick" as const, draft, single: false };
  assert(!request.safeParse({ ...pick, path: first }).success);
  assert(
    !request.safeParse({
      op: "chatFolderRead",
      projectId: randomUUID(),
      ticket: randomUUID(),
      path: first,
    }).success,
  );
  await assert.rejects(call(pick), /系统选择器/);
  const [one, two] = await call(pick, [first, first]);
  assert.deepEqual(await call({ op: "chatFolders" }), []);
  const save = {
    op: "chatProject" as const,
    name: "拒绝",
    pinned: false,
    folders: { draft, previous: [], selected: [one.id, two.id] },
  };
  await assert.rejects(call(save), /重复/);
  await call({ op: "chatFolderDiscard", draft });
  await assert.rejects(call(save), /选择已失效/);
  assert.deepEqual(await call({ op: "chatFolders" }), []);
  const { projectId, selected } = await create();
  const other = await call({
    op: "chatProject",
    name: "旧项目",
    pinned: false,
  });
  await assert.rejects(
    call({ ...save, id: other, folders: { draft, previous: [], selected } }),
    /选择已失效/,
  );
  await call({
    op: "chatProject",
    id: projectId,
    name: "新名称",
    pinned: true,
  });
  const reveal = { op: "chatFolderReveal", projectId, folderId: selected[0] };
  assert(request.safeParse(reveal).success);
  assert(!request.safeParse({ ...reveal, path: first }).success);
  assert(!request.safeParse({ ...reveal, folderId: first }).success);
  const [current] = await call({ op: "chatFolders", projectId });
  assert.equal(current.name, "新名称");
  assert(current.pinned);
  assert.deepEqual(
    current.folders.map((x) => x.id),
    selected,
  );
  const [same] = await call({ ...pick, projectId, single: true }, [first]);
  assert.equal(same.id, selected[0]);
  assert.deepEqual(
    (await call({ op: "chatFolders", projectId: other }))[0].folders,
    [],
  );
  assert.deepEqual((await call({ op: "chatList" })).projects[0], {
    id: projectId,
    name: "新名称",
    pinned: true,
    primaryFolderId: selected[0],
  });
  assert.equal(describeAction(pick, current.folders, false), undefined);
});

test("对话源文件夹 · 只列相对路径，拒绝越界、链接、旧候选、跨项目和同路径替换", async (t) => {
  const { root, call, first, second, create } = projectFixture(t);
  const outside = join(root, "外部.txt");
  fs.writeFileSync(outside, "不应读取");
  for (const dir of [".git", "node_modules", "dist"]) {
    fs.mkdirSync(join(first, dir));
    fs.writeFileSync(join(first, dir, "隐藏"), "不应读取");
  }
  fs.symlinkSync(outside, join(first, "软链接"));
  fs.symlinkSync(root, join(first, "循环"), "dir");
  fs.writeFileSync(join(first, ".env"), "不应读取");
  const { projectId, selected } = await create();
  const other = await call({ op: "chatProject", name: "其他", pinned: false });
  const query = { op: "chatFolderFiles" as const, projectId, query: "" };
  const { items } = await call(query);
  assert.deepEqual(
    items.map((x) => x.title),
    ["示例.ts", "示例.ts"],
  );
  assert(!JSON.stringify(items).includes(root));
  assert.doesNotMatch(JSON.stringify(items), /版本/);
  const preview = {
    op: "chatFolderRead" as const,
    projectId,
    ticket: items[0].ticket,
  };
  await assert.rejects(call({ ...preview, projectId: other }), /不可读/);
  assert.equal(
    new TextDecoder().decode((await call(preview)).bytes),
    "选中版本",
  );
  const result = await call({ ...query, query: "SRC/示例" });
  assert.equal(result.items.length, 1);
  await assert.rejects(call(preview), /失效/);
  const target = join(first, "src", "示例.ts");
  fs.unlinkSync(target);
  fs.linkSync(outside, target);
  preview.ticket = result.items[0].ticket;
  await assert.rejects(call(preview), /含链接/);
  fs.unlinkSync(target);
  fs.symlinkSync(outside, target);
  await assert.rejects(call(preview), /含链接/);
  fs.renameSync(first, first + "-旧");
  fs.mkdirSync(first);
  fs.writeFileSync(join(first, "别的文件"), "不应读取");
  await assert.rejects(call(preview), /被替换/);
  const { items: valid, note } = await call(query);
  assert.match(note!, /1 个源文件夹不可用/);
  assert.equal(valid.length, 1);
  assert.equal(
    (await call({ ...preview, ticket: valid[0].ticket })).folderId,
    selected[1],
  );
  const draft = randomUUID();
  const [newRoot] = await call(
    { op: "chatFolderPick", projectId, draft, single: true },
    [first],
  );
  const update = {
    op: "chatProject" as const,
    id: projectId,
    name: "合成项目",
    pinned: false,
    folders: { draft, previous: selected, selected: [newRoot.id, selected[1]] },
  };
  await call(update);
  await assert.rejects(call(update), /已变化/);
  assert((await call(query)).items.some((x) => x.title === "别的文件"));
  assert.equal(fs.readFileSync(join(second, "示例.ts"), "utf8"), "另一个版本");
});

test("对话源文件夹 · 发送确认副本，换机隔离路径，解绑后拒绝旧草稿，删除项目保留记录", async (t) => {
  const { db, call, first, root, create, engine, queue, provider, end, seen } =
    projectFixture(t);
  const { projectId, selected } = await create();
  const choice = await provider();
  const { items } = await call({
    op: "chatFolderFiles",
    projectId,
    query: "src/",
  });
  const preview = {
    op: "chatFolderRead" as const,
    projectId,
    ticket: items[0].ticket,
  };
  const { bytes, folderId, name } = await call(preview);
  const file = {
    type: "text" as const,
    data: new TextDecoder().decode(bytes),
    folderId,
    name,
    slot: 1,
    chip: true as const,
  };
  const send = {
    op: "chatSend" as const,
    projectId,
    choice,
    input: { text: "请阅读", files: [file] },
  };
  await assert.rejects(
    call({ ...send, projectId: undefined }),
    /不属于当前项目/,
  );
  const source = join(first, "src", "示例.ts");
  fs.writeFileSync(source, "磁盘新版");
  queue.push(answer());
  const thread = await call(send);
  assert.equal((await end(thread)).status, "已完成");
  const sent = JSON.stringify(seen);
  assert.match(sent, /选中版本/);
  assert.doesNotMatch(sent, /磁盘新版|另一个版本/);
  const bindings = db.assets
    .read(db)
    .rows.find((row) => row.name === "项目源文件夹绑定");
  assert.equal(bindings?.count, 2);
  assert(bindings.bytes > 0 && !bindings.light && !bindings.category);
  const messages = JSON.stringify(capturePortable(db, ["chat"], "1.0.0", 1));
  const copies = JSON.stringify(capturePortable(db, ["files"], "1.0.0", 2));
  assert.doesNotMatch(messages, /选中版本/);
  assert.match(copies, /选中版本/);
  const forged = JSON.parse(copies);
  forged.data.files[0].file.folderId = folderId;
  assert.throws(() => validatePortable(forged), /不兼容/);
  for (const value of [
    sent,
    messages,
    copies,
    JSON.stringify([engine.export(), db.assets.read(db)]),
  ]) {
    assert(!value.includes(root));
    assert(!value.includes(folderId));
  }
  await call({
    op: "chatProject",
    id: projectId,
    name: "合成项目",
    pinned: false,
    folders: { draft: randomUUID(), previous: selected, selected: [] },
  });
  await assert.rejects(call(preview), /不可读/);
  await assert.rejects(call(send), /已解绑/);
  await call({ op: "chatRemoveProject", id: projectId });
  assert.equal(db.chatThread(thread).projectId, undefined);
  assert.equal(db.chatTurns(thread)[0].input.files[0].data, "选中版本");
  assert.equal(fs.readFileSync(source, "utf8"), "磁盘新版");
  assert.equal(seen.length, 1);
});

test("对话源文件夹 · 本地 Codex 只接收所选副本，撤销后禁止沿用旧线程", async (t) => {
  const f = projectFixture(t);
  const { call, root, create, end } = f;
  const { messages, state } = mockCodex(t);
  const choice = await managedProjectChoice(f, state);
  const { projectId, selected } = await create();
  const { items } = await call({
    op: "chatFolderFiles",
    projectId,
    query: "src/",
  });
  const { name, bytes, folderId } = await call({
    op: "chatFolderRead",
    projectId,
    ticket: items[0].ticket,
  });
  const id = await call({
    op: "chatSend",
    projectId,
    choice,
    input: {
      text: "分析",
      files: [
        {
          type: "text",
          data: new TextDecoder().decode(bytes),
          name,
          folderId,
          chip: true,
          slot: 1,
        },
      ],
    },
  });
  assert.equal((await end(id)).status, "已完成");
  const events = JSON.stringify(messages);
  assert.match(events, /选中版本/);
  assert.doesNotMatch(events, /另一个版本|项目资料/);
  assert(!events.includes(root) && !events.includes(folderId));
  await call({
    op: "chatProject",
    id: projectId,
    name: "合成项目",
    pinned: false,
    folders: {
      draft: randomUUID(),
      previous: selected,
      selected: [selected[1]],
    },
  });
  await call({ op: "chatSend", id, choice, input });
  assert.match((await end(id)).error!, /引用已变化或失效/);
  assert.equal(messages.filter((m) => m.method === "turn/start").length, 1);
});

test("对话源文件夹 · 历史清理只移除符合条件的归档副本，保留绑定与原件", async (t) => {
  const { db, call, first, create, queue, provider, end } = projectFixture(t);
  const { projectId, selected } = await create();
  const choice = await provider();
  queue.push(answer());
  const thread = await call({
    op: "chatSend",
    projectId,
    choice,
    input: {
      text: "清理样本",
      files: [
        {
          type: "text",
          data: "选中版本",
          name: "示例.ts",
          folderId: selected[0],
          slot: 1,
          chip: true,
        },
      ],
    },
  });
  const turn = await end(thread);
  await call({ op: "chatArchiveProject", id: projectId });
  const now = turn.time + 60 * 86400000;
  const preview = db.retention.handle(
    { op: "cleanupInspect", kind: "attachments", days: 30 },
    db,
    now,
  ) as CleanupPreview;
  assert.equal(preview.count, 1);
  db.retention.handle(
    { op: "cleanupApply", ticket: preview.ticket },
    db,
    now + 1,
  );
  assert.equal(db.chatTurns(thread)[0].input.files.length, 0);
  assert.equal(
    fs.readFileSync(join(first, "src", "示例.ts"), "utf8"),
    "选中版本",
  );
  assert.equal(
    (await call({ op: "chatFolders", projectId }))[0].folders.length,
    2,
  );
});

test("对话 @ 引用按项目检索，发送所选片段，变更、伪造和撤权会阻止发送", async (t) => {
  const { call, provider, queue, end, seen, db } = fixture(t);
  const choice = await provider();
  const projectId = await call({
    op: "chatProject",
    name: "产品",
    pinned: false,
  });
  queue.push(answer("只引用这一句"), answer("已读"), answer("后续"));
  const thread = await call({ op: "chatSend", projectId, input, choice });
  const turn = await end(thread);
  assert.equal(
    (await call({ op: "chatMentions", category: "对话", query: "这一句" })).items.length,
    0,
  );
  for (const query of ["", "对话", "这一句"]) {
    const main = await call({ op: "chatMentions", category:"画布", projectId, query });
    assert(!main.items.some(item => item.source.kind === "对话"));
  }
  const result = await call({ op: "chatMentions", category: "对话", projectId, query: "这一句" });
  assert.equal(result.items.length, 1);
  const source = result.items[0].source;
  assert.deepEqual(source, { kind: "对话", thread, turn: turn.id });
  await assert.rejects(call({ op: "chatMentionRead", source }), /失效/);
  const file = await call({ op: "chatMentionRead", projectId, source });
  const start = file.data.indexOf("只引用");
  assert(start > 0);
  const part = {
    ...file,
    data: file.data.slice(start),
    mention: { ...file.mention!, start },
  };
  const send = {
    op: "chatSend" as const,
    projectId,
    choice,
    input: { text: "分析", files: [part] },
  };
  await assert.rejects(
    call({
      ...send,
      input: { ...input, files: [{ ...part, data: "伪造内容" }] },
    }),
    /变化/,
  );
  const current = await call(send);
  assert.equal((await end(current)).status, "已完成");
  assert.match(JSON.stringify(seen[1].body), /只引用这一句/);
  assert.doesNotMatch(JSON.stringify(seen[1].body), /生成示例|version|mention/);
  db.removeChatThread(thread);
  await assert.rejects(call(send), /已删除/);
  await call({ op: "chatSend", id: current, choice, input });
  await end(current);
  assert.doesNotMatch(JSON.stringify(seen[2].body), /只引用这一句/);
  assert.equal(seen.length, 3);
});

test("对话 @ 引用不会递归带出附件与依赖附件的回答", async (t) => {
  const { call, provider, queue, end } = fixture(t);
  const choice = await provider();
  queue.push(answer("未授权回复"));
  const id = await call({
    op: "chatSend",
    choice,
    input: {
      text: "普通问题",
      files: [{ name: "a.md", data: "未授权附件", type: "text" }],
    },
  });
  await end(id);
  assert.equal(
    (await call({ op: "chatMentions", category: "对话", query: "未授权" })).items.length,
    0,
  );
  const { items } = await call({ op: "chatMentions", category: "对话", query: "普通问题" });
  const file = await call({ op: "chatMentionRead", source: items[0].source });
  assert.match(file.data, /普通问题/);
  assert.doesNotMatch(file.data, /未授权/);
});

test("对话 @ 工作区、画布、任务与 Bug 摘要按真实身份回读，排除密钥和过期快照", async (t) => {
  const { call, db, provider, seen } = fixture(t);
  const id = randomUUID(),
    node = randomUUID();
  const board = {
    id,
    revision: 1,
    nodes: [
      { id: randomUUID(), name: "登录方案", goal: "目标", deps: [] },
      { id: node, name: "登录测试", check: "验收", deps: [] },
    ],
  };
  db.putRecord("demand", id, board);
  db.putRecord("workspace", id, {
    id,
    name: "登录",
    number: "91",
    authId: randomUUID(),
    updated: 1,
    product: "产品",
    owner: "本人",
  });
  db.putRecord("story", id, {
    time: 100,
    tasks: [
      {
        id: "27",
        name: "登录任务",
        status: "进行中",
        url: "https://private.test",
      },
    ],
  });
  t.mock.method(db, "checklist", () => [
    {
      s: 1,
      code: "#18",
      identity: "internal-account",
      repo: "登录产品",
      title: "登录异常",
      status: "激活",
      who: "password=hidden",
    },
  ]);
  assert.deepEqual((await call({op:"chatMentions",category:"对话",query:"登录"})).items,[]);
  const items=[];
  for(const category of ["需求","任务","画布","Bug"] as const){
    const page=await call({op:"chatMentions",category,query:"登录"});
    assert(page.items.every(({source})=>source.kind===category||(category==="任务"&&source.kind==="子任务")));
    items.push(...page.items);
  }
  assert(!request.safeParse({op:"chatMentions",query:"登录"}).success);
  assert.deepEqual(
    items.map((x) => x.source.kind).sort(),
    ["需求", "任务", "子任务", "画布", "Bug"].sort(),
  );
  const files = await Promise.all(
    items.map(({ source }) => call({ op: "chatMentionRead", source })),
  );
  const text = JSON.stringify(files);
  assert.doesNotMatch(text, /internal-account|private.test|hidden/);
  assert.match(text, /验收/);
  assert.match(text, /TASK-27/);
  assert.match(text, /Bug-18/);
  const choice = await provider();
  db.putRecord("demand", id, { ...board, revision: 2 });
  await assert.rejects(
    call({ op: "chatSend", input: { ...input, files }, choice }),
    /变化/,
  );
  db.putRecord("demandDeleted", id, { id });
  assert.equal(
    (await call({ op: "chatMentions",category:"画布", query: "登录方案" })).items.length,
    0,
  );
  assert.equal(seen.length, 0);
});

test("对话 @ 知识校验授权目录及版本，记忆只允许有效确认项", async (t) => {
  const { engine, call, db, provider, seen } = fixture(t);
  const projectId = await call({
    op: "chatProject",
    name: "示例",
    pinned: false,
  });
  const projects = (await engine.handle({ op: "knowledgeIndex" })) as {
    projects: { key: string }[];
  };
  const project = projects.projects[0].key;
  const dir = fs.realpathSync(mkdtempSync(join(tmpdir(), "mention-kb-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(join(dir, "sample.md"), "示例规范");
  await engine.handle({ op: "knowledgeBind", project }, dir);
  for (const state of ["候选", "已确认", "已撤销"]) {
    const id = randomUUID();
    db.putRecord("kbMemory", id, {
      id,
      scope: project,
      revision: 1,
      topic: "示例" + state,
      text: "内容",
      state,
      kind: "事实",
      expires: null,
    });
  }
  assert.equal(
    (await call({ op: "chatMentions", category:"知识", query: "示例" })).items.length,
    0,
  );
  const items=[];
  for(const category of ["知识","记忆"] as const){
    const page=await call({op:"chatMentions",category,projectId,query:"示例"});
    assert(page.items.every(({source})=>source.kind===category));
    items.push(...page.items);
  }
  assert.equal(items.length, 2);
  assert(items.some((x) => x.title === "示例已确认"));
  const source = items.find((x) => x.source.kind === "知识")!.source;
  const file = await call({ op: "chatMentionRead", projectId, source });
  assert.match(file.data, /示例规范/);
  const choice = await provider();
  fs.writeFileSync(join(dir, "sample.md"), "已修改");
  await assert.rejects(
    call({
      op: "chatSend",
      choice,
      projectId,
      input: { ...input, files: [file] },
    }),
    /版本已变化/,
  );
  assert.equal(seen.length, 0);
});
test("对话 @ 本地 Codex 按标记发送，多轮保留普通附件，来源变化阻止重试", async (t) => {
  const { call, db, end, messages, state, choice } = await accountBindingFixture(t);
  const id = randomUUID();
  const record = {
    id,
    scope: "user",
    topic: "回复偏好",
    kind: "偏好",
    state: "已确认",
    text: "只在这一轮展示",
    expires: null,
    revision: 1,
  };
  db.putRecord("kbMemory", id, record);
  const file = await call({
    op: "chatMentionRead",
    source: { kind: "记忆", id },
  });
  const files = [
    { ...file, slot: 1 },
    { type: "text" as const, name: "notes.md", data: "普通附件内容" },
  ];
  const command = {
    op: "chatSend" as const,
    choice,
    input: { text: "核对 @【记忆1】", files },
  };
  assert(
    !request.safeParse({ ...command, input: { files, text: "内容已删除" } })
      .success,
  );
  assert(
    !request.safeParse({
      ...command,
      input: { files: [files[0], files[0]], text: command.input.text },
    }).success,
  );
  const chips = { ...command, input: { text: "请分析", files: [{...files[0], chip:true as const},files[1]] } };
  assert(!request.safeParse({...chips,input:{text:"请分析",files:[{...file,chip:true}]}}).success);
  const thread = await call(chips);
  assert.equal((await end(thread)).status, "已完成");
  const sent = JSON.stringify(
    messages.find((m) => m.method === "turn/start")?.params,
  );
  assert.match(sent, /只在这一轮展示/);
  assert.match(sent, /@【记忆1】/);
  assert.doesNotMatch(sent, /kbMemory|revision/);
  await call({ op: "chatSend", id: thread, choice, input });
  await end(thread);
  assert(!messages.some(m=>m.method==="thread/inject_items"));
  assert.equal(messages.filter(m=>m.method==="thread/start").length,1);
  assert.equal((await call({op:"chatRead",id:thread})).turns[0].retainedReferences,true);
  state.login = false;
  const retryId = await call(command);
  const failed = await end(retryId);
  assert.equal(failed.status, "失败");
  state.login = true;
  db.putRecord("kbMemory", id, { ...record, state: "已撤销" });
  await call({op:"chatSend",id:thread,choice,input});
  assert.match((await end(thread)).error!, /引用已变化或失效/);
  assert.equal(messages.filter(m => m.method === "thread/start").length, 1);
  assert(!messages.some(m => m.method === "thread/inject_items"));
  await assert.rejects(
    call({ ...command, id: retryId, retry: failed.id }),
    /失效/,
  );
  assert.equal(
    (await call({ op: "chatRead", id: retryId })).turns[0].id,
    failed.id,
  );
});

test("对话统计分协议读取尾帧与累计用量，缺失不填零，统计不重放", async (t) => {
  const { call, provider, queue, seen, end, db } = fixture(t);
  const chat = await provider({ host: "https://api.openai.com/v1" });
  const gateway = await provider({ name: "兼容网关" });
  const responses = await provider({ name: "回应", protocol: "responses" });
  const messages = await provider({ name: "消息", protocol: "messages" });
  const stop = {
    choices: [{ delta: { content: "已收到" }, finish_reason: "stop" }],
  };
  queue.push(
    stream(stop, {
      choices: [],
      usage: {
        prompt_tokens: 97000,
        context_window: 128000,
        completion_tokens: 338,
        private: "隐藏字段",
      },
    }),
    stream(stop),
    stream(stop, {
      choices: [],
      usage: { prompt_tokens: -1, completion_tokens: "20" },
    }),
    stream(
      {
        type: "response.output_item.added",
        item: { type: "web_search_call", id: "web" },
      },
      {
        type: "response.output_item.done",
        item: { type: "web_search_call", id: "web" },
      },
      { type: "response.output_text.delta", delta: "已收到" },
      {
        type: "response.completed",
        response: { usage: { input_tokens: 27, output_tokens: 4 } },
      },
    ),
    stream(
      {
        type: "message_start",
        message: {
          usage: {
            input_tokens: 10,
            cache_read_input_tokens: 9,
            cache_creation_input_tokens: 2,
            output_tokens: 1,
          },
        },
      },
      {
        type: "content_block_delta",
        delta: { type: "text_delta", text: "已收到" },
      },
      { type: "message_delta", usage: { output_tokens: 3 } },
      { type: "message_delta", usage: { output_tokens: 8 } },
      { type: "message_stop" },
    ),
    Response.json({
      choices: [{ message: { content: "完成" } }],
      usage: { prompt_tokens: 0, completion_tokens: 5 },
    }),
  );
  const id = await call({ op: "chatSend", choice: chat, input });
  const first = await end(id);
  assert.equal(first.stats?.inputTokens, 97000);
  assert.equal(first.stats.outputTokens, 338);
  assert.equal(first.stats.contextWindow, 128000);
  assert.equal(first.stats.contextTokens, 97338);
  assert.equal(first.stats.requests, 1);
  assert.equal(typeof first.stats.firstTextMs, "number");
  assert.deepEqual(db.chatTurns(id)[0].stats, first.stats);
  assert.doesNotMatch(JSON.stringify(first), /隐藏字段/);
  assert.deepEqual(seen[0].body.stream_options, { include_usage: true });
  await call({ op: "chatSend", choice: chat, id, input });
  const second = await end(id);
  assert.equal(second.stats?.inputTokens, undefined);
  assert.doesNotMatch(JSON.stringify(seen[1].body), /97000|inputTokens|toolMs/);
  const invalid = await end(
    await call({ op: "chatSend", choice: gateway, input }),
  );
  assert.equal(invalid.status, "已完成");
  assert.equal(invalid.stats?.inputTokens, undefined);
  assert.equal(invalid.stats?.outputTokens, undefined);
  assert.equal(seen[2].body.stream_options, undefined);
  const response = await end(
    await call({ op: "chatSend", choice: responses, input }),
  );
  assert.equal(response.stats?.inputTokens, 27);
  assert.equal(response.stats.outputTokens, 4);
  assert.equal(response.stats.contextTokens, 31);
  assert.equal(response.stats.contextWindow, undefined);
  assert.equal(response.stats.toolCalls, 1);
  const message = await end(
    await call({ op: "chatSend", choice: messages, input }),
  );
  assert.equal(message.stats?.inputTokens, 21);
  assert.equal(message.stats.outputTokens, 8);
  assert.equal(message.stats.contextTokens, 29);
  const json = await end(
    await call({ op: "chatSend", choice: gateway, input }),
  );
  assert.equal(json.stats?.inputTokens, 0);
  assert.equal(json.stats.outputTokens, 5);
});

test("对话统计只累加本轮 Codex 用量，重复回执和其他线程不计", async (t) => {
  const { state } = mockCodex(t);
  const { provider, call, end } = fixture(t);
  const choice = await provider(local);
  /** 模拟同一原生线程上的多次请求，total 中带有历史用量。 */
  function usage(
    totalTokens: number,
    inputTokens: number,
    outputTokens: number,
  ) {
    return {
      method: "thread/tokenUsage/updated",
      params: {
        tokenUsage: {
          modelContextWindow: 1000,
          last: { inputTokens, outputTokens },
          total: { totalTokens },
        },
      },
    };
  }
  const other = usage(12000, 1000, 100);
  state.events = [
    { ...other, params: { ...other.params, threadId: "其他线程" } },
    { ...other, params: { ...other.params, turnId: "其他轮次" } },
    usage(10101, 91, 10),
    usage(10101, 91, 10),
    usage(10251, 135, 15),
  ];
  const id = await call({ op: "chatSend", choice, input });
  const first = await end(id);
  assert.equal(first.stats?.requests, 2);
  assert.equal(first.stats.inputTokens, 226);
  assert.equal(first.stats.outputTokens, 25);
  assert.equal(first.stats.contextWindow, 1000);
  assert.equal(first.stats.contextTokens, 150);
  state.events = [usage(10300, 45, 4)];
  await call({ op: "chatSend", choice, input, id });
  const next = await end(id);
  assert.equal(next.stats?.requests, 1);
  assert.equal(next.stats.inputTokens, 45);
  assert.equal(next.stats.contextTokens, 49);
});

test("对话统计按实际起止合并重叠工具，停止后晚到事件不改快照", async (t) => {
  const { provider } = fixture(t);
  let now = 1000;
  const updates = new ChatUpdates(
    {
      id: "turn",
      time: 1000,
      choice: await provider(),
      providerName: "模拟",
      reply: "",
      input,
      status: "生成中",
    },
    () => {},
    undefined,
    undefined,
    undefined,
    () => now,
  );
  now += 250;
  updates.firstText();
  updates.tool("a", true);
  now += 300;
  updates.tool("b", true);
  updates.tool("a", false);
  now += 200;
  updates.firstText();
  const stats = updates.finishStats(750);
  now += 100;
  updates.tool("b", false);
  assert.deepEqual(stats, { firstTextMs: 250, toolMs: 500, toolCalls: 2 });
  updates.tool("no-start", false);
  assert.equal(updates.finishStats(900).toolMs, undefined);
});

test("对话统计等待可选尾帧有上限，兼容网关保持连接不拖住已完成正文", async (t) => {
  const { provider, call, queue, db } = fixture(t);
  const choice = await provider();
  let notifyClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    notifyClosed = resolve;
  });
  queue.push(
    new Response(
      new ReadableStream({
        /** 只发送正文与结束标志，不再返回用量，也不关闭连接。 */
        start(controller) {
          const stop = {
            choices: [{ delta: { content: "完成" }, finish_reason: "stop" }],
          };
          controller.enqueue(
            new TextEncoder().encode("data: " + JSON.stringify(stop) + "\n\n"),
          );
        },
        /** 记录引擎主动关闭空闲流的时机。 */
        cancel() {
          notifyClosed();
        },
      }),
    ),
  );
  const id = await call({ op: "chatSend", choice, input });
  await Promise.race([
    closed,
    new Promise((_, reject) =>
      setTimeout(() => reject(Error("仍在等待统计")), 1800).unref(),
    ),
  ]);
  await tick();
  assert.equal(db.chatTurns(id)[0].status, "已完成");
  assert.equal(db.chatTurns(id)[0].stats?.outputTokens, undefined);
});

test(
  "项目开发 · 真实目录信任、连续编辑、验证隔离、恢复与只读切换",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const f = await readFixture(t);
    const { engine, state, selection, first, projectId, choice } = f;
    /** 走与桌面相同的两阶段接口，不读取用户的 Codex 登录和信任配置。 */
    async function grant(
      id?: string,
      version?: string,
      mode: "develop" | "review" = "develop",
    ) {
      const cmd = { ...selection, mode, id, version };
      const { ticket } = (await engine.handle(cmd, "preview")) as {
        ticket: string;
      };
      return (await engine.handle(cmd, "accept:" + ticket)) as ChatReadAccess;
    }
    state.deniedRoot = first;
    await assert.rejects(grant(), /信任/);
    state.deniedRoot = "";
    const initial = await grant();
    assert(!state.sessionTrust.includes(first));
    const seen: string[] = [],
      dirs = new Set<string>();
    state.developStep = (cwd) => {
      dirs.add(cwd);
      const path = join(cwd, "src", "示例.ts");
      seen.push(fs.readFileSync(path, "utf8"));
      fs.writeFileSync(path, "改动" + seen.length);
    };
    const id = await f.send(initial, "开始");
    /** 文件复制异步完成，等待真实的终态而非依赖固定的事件循环次数。 */
    async function finished() {
      for (let i = 0; i < 1000; i++) {
        const turn = (await f.call({ op: "chatRead", id })).turns.at(-1)!;
        if (turn.status !== "生成中") {
          assert.equal(turn.status, "已完成", turn.error);
          return turn.snapshot?.development;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw Error("开发未结束");
    }
    assert.deepEqual(await finished(), { kind: "edit", revision: 1 });
    const verify = {
      op: "chatProjectSend" as const,
      id,
      version: initial.version,
      input,
      choice,
      projectId,
      verify: true,
    };
    await engine.handle(verify, "desktop");
    assert.deepEqual(await finished(), { kind: "verify", revision: 1 });
    await f.send({ ...initial, id }, "第二次开发");
    assert.deepEqual(await finished(), { kind: "edit", revision: 2 });
    const diff = { op: "chatDevelopmentDiff" as const, id, projectId, version: initial.version, revision: 2 };
    assert(request.safeParse(diff).success);
    assert(!request.safeParse({ ...diff, path: first }).success);
    assert(!request.safeParse({ ...diff, detail: { scan: randomUUID(), index: -1 } }).success);
    await assert.rejects(f.call({ ...diff, id: randomUUID() }));
    await assert.rejects(f.call({ ...diff, projectId: randomUUID() }));
    await assert.rejects(f.call({ ...diff, version: randomUUID() }));
    await assert.rejects(f.call({ ...diff, revision: 1 }));
    const list = await f.call(diff);
    assert(list.kind === "list");
    assert.deepEqual(list.changes.map(c => c.path), ["src/示例.ts"]);
    const detail = { ...diff, detail: { scan: list.scan, index: 0 } };
    const compared = await f.call(detail);
    assert(compared.kind === "detail");
    assert.equal(compared.baseline?.text, "选中版本");
    // 模拟器的第 2 次写入属于验证轮，只有第 1、3 次编辑进入已保存版本。
    assert.equal(compared.saved?.text, "改动3");
    assert.equal(compared.original?.text, "选中版本");
    assert.equal(describeAction(detail, compared, false), undefined);
    const publish = { ...diff, op:"chatDevelopmentPublish" as const, scan:list.scan, action:{kind:"apply" as const,indices:[0]} };
    assert(!request.safeParse({...publish,approve:true}).success);
    assert(!request.safeParse({...publish,path:first}).success);
    assert(!request.safeParse({...publish,action:{kind:"apply",indices:[0,0]}}).success);
    await assert.rejects(f.call(publish),/主窗口/);
    await assert.rejects(engine.handle({...publish,version:randomUUID()},"preview"));
    await assert.rejects(engine.handle({...publish,id:randomUUID()},"preview"));
    await assert.rejects(engine.handle({...publish,scan:randomUUID()},"preview"));
    const approval = await engine.handle(publish,"preview") as {ticket:string;detail:string};
    assert(approval.ticket && approval.detail.includes("src/示例.ts"));
    assert(!approval.detail.includes("改动3"));
    assert.equal(describeAction(publish, {message:"取消"}, false),undefined);
    assert(!JSON.stringify(await f.call({ op: "chatRead", id })).includes(list.scan));
    assert.deepEqual(seen, ["选中版本", "改动1", "改动1"]);
    assert.equal(dirs.size, 3);
    assert.equal(
      fs.readFileSync(join(first, "src", "示例.ts"), "utf8"),
      "选中版本",
    );
    engine.releaseProjectAccess();
    await assert.rejects(engine.handle(verify, "desktop"), /失效/);
    await assert.rejects(f.call(detail));
    await assert.rejects(engine.handle(publish,"accept:"+approval.ticket));
    // 重授只使用保存的源码和重新核实的规则，不会打开新增的超限文件。
    const large = join(first, "new.bin");
    fs.writeFileSync(large, "");
    fs.truncateSync(large, 65 * 1024 * 1024);
    const next = await grant(id);
    assert.equal(next.segment, initial.segment);
    assert.equal(next.development?.revision, 2);
    await assert.rejects(f.authorize(id, next.version));
    await assert.rejects(f.send(next, "旧开发授权必须失效"), /失效/);
    fs.unlinkSync(large);
    const review = await grant(id, undefined, "review");
    assert.notEqual(review.segment, next.segment);
    await assert.rejects(f.call({ ...detail, version: review.version }));
    const audited = await f.call({ ...diff, version: review.version });
    assert(audited.kind === "list");
    assert.deepEqual(audited.changes, list.changes);
    assert.equal(audited.writable,false);
    await assert.rejects(engine.handle({...publish,version:review.version,scan:audited.scan},"preview"));
    await assert.rejects(
      engine.handle({ ...verify, version: review.version }, "desktop"),
      /请先授权副本开发/,
    );
    await f.send(review, "审阅");
    assert.deepEqual(await finished(), { kind: "review", revision: 2 });
    const read = await f.authorize(id, review.version);
    assert.equal(read.development, undefined);
    assert.notEqual(read.segment, review.segment);
    await assert.rejects(f.call({ ...diff, version: read.version }));
    assert.equal(seen.length, 3);
    engine.releaseProjectAccess();
  },
);

test(
  "项目开发回写 · 普通目录仅接受同一清单的主进程确认，拒绝错配与重复答复",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const { engine, call, send, selection, projectId, first, state } = await readFixture(t);
    state.trustedRoot = first;
    const cmd = { ...selection, mode: "develop" as const };
    const approval = await engine.handle(cmd, "preview") as { ticket: string };
    const grant = await engine.handle(cmd, "accept:" + approval.ticket) as ChatReadAccess;
    state.developStep = (cwd) => {
      fs.writeFileSync(join(cwd, "src", "示例.ts"), "开发成果");
      fs.writeFileSync(join(cwd, "new.txt"), "未选内容");
    };
    const id = await send(grant, "开发");
    for (let i = 0; i < 1000; i++) {
      const turn = (await call({ op: "chatRead", id })).turns.at(-1)!;
      if (turn.status !== "生成中") {
        assert.equal(turn.status, "已完成", turn.error);
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const diff = { op: "chatDevelopmentDiff" as const, id, projectId, version: grant.version, revision: 1 };
    /** 经引擎协议重取清单和桌面确认票据。 */
    async function prepare() {
      const list = await call(diff);
      assert(list.kind === "list" && list.writable);
      const index = list.changes.find(c => c.path === "src/示例.ts")!.index;
      const apply = { ...diff, op: "chatDevelopmentPublish" as const, scan: list.scan,
        action: { kind: "apply" as const, indices: [index] } };
      const preview = await engine.handle(apply, "preview") as { ticket: string; detail: string };
      assert(preview.detail.includes(first) && !preview.detail.includes("new.txt"));
      return { apply, decision: "accept:" + preview.ticket };
    }
    const wrong = await prepare();
    await assert.rejects(engine.handle({ ...wrong.apply, action: { kind: "apply", indices: [0] } }, wrong.decision));
    assert(!fs.existsSync(join(first, "new.txt")));
    const { apply, decision } = await prepare();
    const result = await engine.handle(apply, decision) as { message: string };
    assert.match(result.message, /已完成回写/);
    assert.equal(fs.readFileSync(join(first, "src", "示例.ts"), "utf8"), "开发成果");
    assert(!fs.existsSync(join(first, "new.txt")));
    await assert.rejects(engine.handle(apply, decision));
    const after = await call(diff);
    assert(after.kind === "list" && !after.recovery);
    assert.deepEqual(after.changes.map(c => c.state), ["待审阅", "已一致"]);
    // 首次发布在确认等待期间也不能沿用撤销前的信任。
    const next = {...apply,scan:after.scan,action:{kind:"apply" as const,indices:[0]}};
    const check = await engine.handle(next,"preview") as {ticket:string};
    state.deniedRoot = first;
    await assert.rejects(engine.handle(next,"accept:"+check.ticket),/信任/);
    assert(!fs.existsSync(join(first, "new.txt")));
  },
);

test(
  "项目开发 · 验证队列不能引导编辑轮或继承已撤销的许可",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const { engine, call, send, selection, projectId, first, state, choice } =
      await readFixture(t);
    state.trustedRoot = first;
    state.hold = true;
    const cmd = { ...selection, mode: "develop" as const };
    const { ticket } = (await engine.handle(cmd, "preview")) as {
      ticket: string;
    };
    const grant = (await engine.handle(
      cmd,
      "accept:" + ticket,
    )) as ChatReadAccess;
    const id = await send(grant, "正在编辑");
    const read = () => call({ op: "chatRead", id });
    const queueAfter = (await read()).turns[0].id;
    await engine.handle(
      {
        op: "chatProjectSend",
        id,
        version: grant.version,
        choice,
        projectId,
        queueAfter,
        input,
        verify: true,
      },
      "desktop",
    );
    await send({ ...grant, id }, "后续编辑", queueAfter);
    // 同时保留一条可引导的普通编辑消息，证明校验发生在引导实际就绪之后。
    for (let i = 0; i < 500 && !(await read()).queue?.items[1].steerable; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    const [check, edit] = (await read()).queue!.items;
    assert(edit.steerable);
    assert(check.verify && !check.steerable);
    await assert.rejects(
      call({
        op: "chatQueue",
        id, version:(await read()).queue!.version,
        item: check.id,
        turnId: queueAfter,
        action: "steer",
      }),
      /引导/,
    );
    await call({
      op: "chatAccessRevoke",
      id,
      projectId,
      version: grant.version,
    });
    assert.equal((await read()).turns[0].status, "已停止");
    await assert.rejects(
      call({ op: "chatQueue", id, item: check.id, version:(await read()).queue!.version, action: "resume" }),
      /撤销/,
    );
  },
);

test(
  "原生审批 · 开发作业核对主进程票据、保存脱敏摘要并在撤权时废止确认",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const f = await readFixture(t);
    const { engine, state, selection, first } = f;
    state.trustedRoot = first;
    const sample = join(first, "node_modules", "sample");
    fs.mkdirSync(sample, { recursive: true });
    fs.writeFileSync(join(sample, "package.json"), "{}");
    state.requestDependency = true;
    const cmd = { ...selection, mode: "develop" as const, dependencies: true };
    const { ticket } = (await engine.handle(cmd, "preview")) as { ticket: string };
    const grant = (await engine.handle(cmd, "accept:" + ticket)) as ChatReadAccess;
    const id = await f.send(grant, "核对类型");
    /** 等待跨进程的请求发布或作业结束，避免依赖磁盘复制耗时。 */
    async function wait(pending: boolean) {
      for (let i = 0; i < 1000; i++) {
        const read = await f.call({ op: "chatRead", id });
        if ((pending && read.nativeReviews?.length) || read.turns.at(-1)?.status !== "生成中") {
          assert.equal(!!read.nativeReviews?.length, pending, read.turns.at(-1)?.error);
          return read;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw Error("审批状态未更新");
    }
    const review = (await wait(true)).nativeReviews![0];
    assert.equal((await f.call({op:"chatRead",id,page:{}})).nativeReviews?.[0].nonce, review.nonce);
    assert.deepEqual(review.files, ["sample/package.json"]);
    assert.equal((await f.call({ op: "chatList" })).pendingApprovals?.[id], 1);
    const decision = {
      op: "chatNativeDecision" as const, id, turnId: review.turnId,
      nonce: review.nonce, file: 0,
    };
    assert(request.safeParse(decision).success);
    assert(!request.safeParse({ ...decision, path: first }).success);
    assert(!request.safeParse({ ...decision, file: -1 }).success);
    await assert.rejects(engine.handle(decision), /主窗口/);
    await assert.rejects(engine.handle({ ...decision, turnId: randomUUID() }, "preview"));
    const preview = (await engine.handle(decision, "preview")) as { ticket: string; detail: string };
    assert.match(preview.detail, /sample\/package.json/);
    await engine.handle(decision, "accept:" + preview.ticket);
    const turn = (await wait(false)).turns[0];
    assert.equal(turn.status, "已完成", turn.error);
    assert.equal(turn.nativeDecisions?.[0].decision, "已允许本轮只读");
    assert.equal(turn.nativeDecisions?.[0].resolved, true);
    assert(!JSON.stringify(turn).includes(review.nonce));
    assert(!JSON.stringify(turn.nativeDecisions).includes("package.json"));
    await assert.rejects(engine.handle(decision, "accept:" + preview.ticket));
    await f.send({ ...grant, id }, "继续");
    const next = (await wait(true)).nativeReviews![0];
    const late = { ...decision, turnId: next.turnId, nonce: next.nonce };
    const prior = (await engine.handle(late, "preview")) as { ticket: string };
    engine.releaseProjectAccess();
    await assert.rejects(engine.handle(late, "accept:" + prior.ticket));
    const stopped = (await wait(false)).turns.at(-1)!;
    assert.equal(stopped.status, "已停止");
    assert.equal(stopped.nativeDecisions?.[0].decision, "已失效");
    assert.equal(state.nativeResults.length, 1);
    assert.equal(fs.readFileSync(join(sample, "package.json"), "utf8"), "{}");
  },
);

/** 注入第一次真实交换后的失败，保留同一 SQLite 和项目现场，从独立的引擎实例检查。 */
for (const legacy of [false,true]) test(
  legacy ? "项目开发回写 · 旧批次移出仍保护原会话且允许删除无关会话" : "项目开发回写 · 重启后保护删除、移除、解绑、重叠根和移动，离线恢复不依赖身份或 CLI",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const f = await readFixture(t);
    const { state, engine, first, selected, projectId } = f;
    const file = join(first, "a.txt");
    fs.writeFileSync(file, "A0");
    fs.writeFileSync(join(first, "b.txt"), "B0");
    const ino = fs.lstatSync(file).ino;
    state.trustedRoot = first;
    /** 仅模拟主进程持有预览回执。 */
    async function authorize(
      e: Engine,
      pid = projectId,
      folder = selected[0],
      id?: string,
    ) {
      const m = {
        ...f.selection,
        mode: "develop" as const,
        projectId: pid,
        folderId: folder,
        id,
      };
      const { ticket } = (await e.handle(m, "preview")) as { ticket: string };
      return (await e.handle(m, "accept:" + ticket)) as ChatReadAccess;
    }
    const addon = createRequire(join(process.cwd(), "package.json"))(
      f.host.patchAddon!,
    ) as { step: import("../../apps/engine/src/development/project-write-files").WriteStep };
    const original = addon.step;
    const stub = t.mock.method(
      addon,
      "step",
      (...args: Parameters<typeof original>) => {
        const result = original(...args);
        return args[0] === 1 ? false : result;
      },
    );
    const grant = await authorize(engine);
    state.developStep = (cwd) => {
      fs.writeFileSync(join(cwd, "a.txt"), "A1");
      fs.writeFileSync(join(cwd, "b.txt"), "B1");
    };
    const id = await f.send(grant, "开发");
    for (let i = 0; i < 1500; i++) {
      const turn = (await f.call({ op: "chatRead", id })).turns.at(-1)!;
      if (turn.status !== "生成中") {
        assert.equal(turn.status, "已完成", turn.error);
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    const target = { id, projectId, version: grant.version, revision: 1 };
    const list = await f.call({ ...target, op: "chatDevelopmentDiff" });
    assert(list.kind === "list");
    const apply = {
      ...target,
      op: "chatDevelopmentPublish" as const,
      scan: list.scan,
      action: { kind: "apply" as const, indices: [0, 1] },
    };
    const { ticket } = (await engine.handle(apply, "preview")) as {
      ticket: string;
    };
    await assert.rejects(engine.handle(apply, "accept:" + ticket), /中断/);
    stub.mock.restore();
    engine.releaseProjectAccess();
    assert.equal(fs.readFileSync(file, "utf8"), "A1");
    await assert.rejects(
      engine.handle({ ...f.selection, mode: "direct" }, "preview"),
      /中断的回写/,
    );
    if(legacy){
      const baseDir=join(f.root,"data");
      const dir=join(baseDir,fs.readdirSync(baseDir).find(n=>n.startsWith("orbit-dev-v1-"))!);
      const book=readJournal(dir)!;
      delete book.pending!.owner;
      savePrivate(join(dir,"write-v1.json"),{book,digest:fingerprint(book)});
      fs.unlinkSync(witnessPath(dir));
    }
    const reopened = fixture(t, join(f.root, "data", "temp.sqlite"));
    const { call, engine: e } = reopened;
    const [row] = await call({ op: "chatRecoveryList" });
    assert.equal(row.status, legacy ? "待核实" : "待恢复");
    if(legacy){
      const other=randomUUID();
      reopened.db.putChatThread({...reopened.db.chatThread(id),id:other});
      await call({op:"chatDelete",id:other});
    }
    assert.equal(row.count, 2);
    assert(!JSON.stringify(row).includes("A1"));
    assert.equal((await call({ op: "chatList" })).recoveryCount, 1);
    const del = { op: "chatDelete" as const, id };
    await assert.rejects(call(del), /待恢复/);
    await assert.rejects(
      call({ op: "chatRemoveProject", id: projectId }),
      /待恢复/,
    );
    await assert.rejects(
      call({
        op: "chatProject",
        id: projectId,
        name: "合成项目",
        pinned: false,
        folders: {
          draft: randomUUID(),
          previous: selected,
          selected: [selected[1]],
        },
      }),
      /待恢复/,
    );
    await call({ op: "chatUpdate", id, data: { projectId: null } });
    await assert.rejects(call(del), /待恢复/);
    await call({ op: "chatUpdate", id, data: { projectId } });
    await assert.rejects(authorize(e), /待恢复/);
    const originalGrant = await authorize(e, projectId, selected[0], id);
    const resumed = await call({
      ...target,
      version: originalGrant.version,
      op: "chatDevelopmentDiff",
    });
    assert(resumed.kind === "list" && resumed.recovery?.batch === row.batch);
    const continuation = {
      ...target,
      version: originalGrant.version,
      op: "chatDevelopmentPublish" as const,
      scan: resumed.scan,
      action: { kind: "continue" as const, batch: row.batch },
    };
    const check = (await e.handle(continuation, "preview")) as {
      ticket: string;
    };
    state.deniedRoot = first;
    await assert.rejects(
      e.handle(continuation, "accept:" + check.ticket),
      /信任/,
    );
    assert.equal(fs.readFileSync(join(first, "b.txt"), "utf8"), "B0");
    state.deniedRoot = "";
    e.releaseProjectAccess();
    // 同项目不同文件同样不能从半写入目录建立新基准。跨项目测试父根和子根两种方向。
    for (const root of [first, join(first, "src")]) {
      const draft = randomUUID();
      const [bound] = await call(
        { op: "chatFolderPick", draft, single: false },
        [root],
      );
      const pid = await call({
        op: "chatProject",
        name: "其他" + draft,
        pinned: false,
        folders: { draft, previous: [], selected: [bound.id] },
      });
      await assert.rejects(authorize(e, pid, bound.id), /待恢复/);
    }
    state.trustedRoot = f.second;
    await authorize(e, projectId, selected[1]);
    e.releaseProjectAccess();
    state.trustedRoot = first;
    state.identities.set(state.projectHome, "changed");
    await assert.rejects(authorize(e, projectId, selected[0], id), /认证已变化/);
    // 独立登录先拦截错号。再模拟已核对的新身份，单独证明跨身份仍不能绕过回写保护。
    const originalAuth = reopened.db.codexAccounts()[0];
    reopened.db.putCodexAccount({
      ...originalAuth,
      identityKey: codexIdentity({ userId: "changed", workspaceRouting: { chatgptAccountId: "demo" } }),
    });
    await assert.rejects(authorize(e, projectId, selected[0], id), /待恢复/);
    reopened.db.putCodexAccount(originalAuth);
    state.identities.set(state.projectHome, "account");
    state.cliVersion = "0.181.0";
    await assert.rejects(authorize(e, projectId, selected[0], id), /CLI/);
    state.login = false;
    state.trustedRoot = "";
    fs.writeFileSync(join(first, "AGENTS.md"), "变更说明");
    const before = f.messages.length;
    const local = {
      op: "chatRecoverWrite" as const,
      batch: row.batch,
      action: "restore" as const,
    };
    assert(!request.safeParse({ ...local, path: first }).success);
    await assert.rejects(call(local), /桌面/);
    await assert.rejects(e.handle({ ...local, action: "cleanup" }, "preview"));
    const preview = async () =>
      (await e.handle(local, "preview")) as { ticket: string; detail: string };
    const cancelled = await preview();
    assert(
      cancelled.detail.includes(first) && !cancelled.detail.includes("A1"),
    );
    await e.handle(local, "cancel:" + cancelled.ticket);
    await assert.rejects(e.handle(local, "accept:" + cancelled.ticket));
    const stale = await preview();
    e.releaseProjectAccess();
    await assert.rejects(e.handle(local, "accept:" + stale.ticket));
    const stopped = await preview();
    await call({ op: "chatRecoveryStop", batch: row.batch });
    await assert.rejects(e.handle(local, "accept:" + stopped.ticket));
    assert.equal(fs.readFileSync(file, "utf8"), "A1");
    const approved = await preview();
    await e.handle(local, "accept:" + approved.ticket);
    await assert.rejects(e.handle(local, "accept:" + approved.ticket));
    assert.equal(f.messages.length, before);
    assert.equal(fs.lstatSync(file).ino, ino);
    assert.equal(fs.readFileSync(file, "utf8"), "A0");
    assert.deepEqual(await call({ op: "chatRecoveryList" }), []);
    await call(del);
    await call({ op: "chatRemoveProject", id: projectId });
  },
);

/** 用实际系统确认的两步协议授权，模型只拿到经引擎核实的目录。 */
async function directFixture(t: TestContext) {
  const f = await readFixture(t);
  const { state, engine, selection, first } = f;
  state.trustedRoot = first;
  const select = { ...selection, mode: "direct" as const };
  /** 同一个真实会话可换审批人，每次都需要新预览票据。 */
  async function enable(
    approval?: "full" | "user" | "auto_review",
    id?: string,
    version?: string,
  ) {
    const q = { ...select, approval, id, version };
    const p = (await engine.handle(q, "preview")) as {
      ticket: string;
      detail: string;
    };
    assert.ok(p.detail.includes(first));
    assert.match(p.detail, /不会回滚/);
    return (await engine.handle(q, "accept:" + p.ticket)) as ChatReadAccess;
  }
  return { ...f, enable, select };
}

for (const scenario of ["延迟正常退出", "退出后管道未关闭", "非零退出", "超时强杀", "等待时停止"] as const) {
  test("当前工作区 · CLI 收尾 · " + scenario, { skip: process.platform !== "darwin" }, async t => {
    const { enable, send, end, call, state, messages, first, db } = await directFixture(t);
    const grant = await enable();
    // 只推进关闭宽限期，不让模拟时钟影响授权预检。
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const ready = new Promise<MockExit>(resolve => { state.exitProbe = resolve; });
    const id = await send(grant, "统计文件");
    const exit = await ready;
    const turn = db.chatTurns(id)[0];
    assert(activeProjects.has(first));
    assert.equal(turn.status, "生成中");
    const killed = state.killed;
    if (scenario === "延迟正常退出") {
      t.mock.timers.tick(4000);
      assert.equal(state.killed, killed);
      assert(activeProjects.has(first));
      exit(0);
    } else if (scenario === "退出后管道未关闭") {
      exit(0, false);
    } else if (scenario === "非零退出") {
      exit(7);
    } else if (scenario === "超时强杀") {
      t.mock.timers.tick(15000);
      assert.equal(state.killed, killed + 1);
    } else {
      await call({ op: "chatStop", id, turnId: turn.id });
      await tick();
      assert.equal(state.killed, killed + 1);
    }
    const result = await end(id);
    const success = scenario === "延迟正常退出" || scenario === "退出后管道未关闭";
    assert.equal(result.status, success ? "已完成" : scenario === "等待时停止" ? "已停止" : "失败");
    if (result.status === "失败") assert.match(result.error ?? "", /退出/);
    assert.equal(messages.filter(m => m.method === "turn/start").length, 1);
    assert(!activeProjects.has(first));
    if (success) {
      const binding = db.nativeBinding(id, turn.id);
      assert(binding?.turnId);
      assert.equal(binding.pending, undefined);
    }
    t.mock.timers.reset();
  });
}

test(
  "当前工作区 · 停止发送仅取消对应的授权或刚提交的轮次，迟到的停止不影响新请求",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const { engine, call, select, projectId, choice, db, messages } = await directFixture(t);
    const command = { ...select, primaryOnly: true as const, requestId: randomUUID() };
    const cancel = { op: "chatAccessCancel" as const, projectId, requestId: command.requestId };
    const first = await engine.handle(command, "preview") as { ticket: string };
    await call(cancel);
    await assert.rejects(engine.handle(command, "accept:" + first.ticket), /授权已失效/);
    assert.equal(db.chatThreads().length, 0);
    assert.ok(!messages.some(m => m.method === "turn/start"));

    const next = { ...command, requestId: randomUUID() };
    const preview = await engine.handle(next, "preview") as { ticket: string };
    await call(cancel);
    const grant = await engine.handle(next, "accept:" + preview.ticket) as ChatReadAccess;
    const id = await engine.handle({
      op: "chatProjectSend", projectId, choice, input, version: grant.version, requestId: next.requestId,
    }, "desktop") as string;
    await call(cancel);
    assert.equal(db.chatTurns(id)[0].status, "生成中");
    await call({ ...cancel, requestId: next.requestId });
    assert.equal(db.chatTurns(id)[0].status, "已停止");
    assert.equal((await call({ op: "chatList" })).readAccess?.[0]?.version, grant.version);
  },
);

test(
  "当前工作区 · 默认开发只使用主目录，旧普通会话分段，保留主动选择的普通对话",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const { engine, call, select, projectId, selected, choice, send, end, first, messages, db, state } =
      await directFixture(t);
    state.trustedRoot = "";
    const command = { ...select, primaryOnly: true as const, approval: "auto_review" as const };
    const ordinary = { op: "chatSend" as const, choice, projectId, input };
    const id = await call(ordinary);
    await end(id);
    const plain = await call({ ...ordinary, plainChat: true });
    await end(plain);
    assert.equal(db.chatThread(plain).plainChat, true);
    assert.equal((await call({ op: "chatList" })).projects[0].primaryFolderId, selected[0]);
    for (const invalid of [
      { id: plain }, { folderId: selected[1] }, { approval: "full" as const },
    ]) {
      await assert.rejects(engine.handle({ ...command, ...invalid }, "preview"), /权限或主目录已变化/);
    }
    /** 模拟主进程消费一次性票据，首次发送和重开均重新校验。 */
    async function prepare() {
      const m = { ...command, id };
      const preview = await engine.handle(m, "preview") as { ticket: string };
      return await engine.handle(m, "accept:" + preview.ticket) as ChatReadAccess;
    }
    const grant = await prepare();
    await send(grant, "统计当前目录的文件");
    const turn = await end(id);
    assert.equal(turn.status, "已完成", turn.error);
    assert.equal(turn.snapshot?.direct, "auto_review");
    assert.deepEqual(state.sessionTrust, [first]);
    assert.equal(db.chatTurns(id)[0].snapshot, undefined);
    const start = messages.findLast(m => m.method === "thread/start")!.params;
    assert.equal(start.cwd, first);
    assert.equal(start.sandbox, "workspace-write");
    assert.doesNotMatch(String(start.developerInstructions), /对话助手|禁止访问本机文件系统|附件编号/);
    engine.releaseProjectAccess();
    const next = await prepare();
    assert.equal(next.segment, grant.segment);
    await call({ op: "chatAccessRevoke", id, projectId, version: next.version });
    await assert.rejects(prepare(), /权限或主目录已变化/);
  },
);

test(
  "当前工作区 · 默认自动审批，真实 cwd、续聊、换档分段、降为只读及撤销不删除原件",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const {
      enable,
      first,
      send,
      end,
      state,
      messages,
      authorize,
      engine,
      projectId,
      db,
      call,
    } = await directFixture(t);
    const target = join(first, "current.txt");
    fs.writeFileSync(target, "user");
    state.developStep = (cwd) => {
      assert.equal(cwd, first);
      fs.appendFileSync(join(cwd, "current.txt"), "!");
    };
    state.events = [
      {
        method: "item/autoApprovalReview/completed",
        params: {
          reviewId: "one",
          review: { status: "approved", riskLevel: "low" },
          action: { type: "command" },
        },
      },
    ];
    const g = await enable();
    assert.equal(g.direct, "auto_review");
    assert.equal(g.development, undefined);
    const id = await send(g, "编辑");
    const turn = await end(id);
    assert.equal(turn.status, "已完成", turn.error);
    assert.equal(turn.nativeDecisions?.[0].decision, "自动批准");
    assert.equal(fs.readFileSync(target, "utf8"), "user!");
    const start = messages.findLast((x) => x.method === "thread/start")!.params;
    assert.equal(start.sandbox, "workspace-write");
    assert.equal(start.approvalsReviewer, "auto_review");
    assert.match(String(start.developerInstructions), /真实工作区/);
    assert.equal(start.cwd, first);
    assert.ok(!JSON.stringify(db.chatThread(id)).includes(first));
    state.events = [];
    const manual = await enable("user", id, g.version);
    assert.equal(manual.segment, g.segment);
    await assert.rejects(send({ ...g, id }, "旧版"), /失效/);
    await send(manual, "继续");
    const resumed = await end(id);
    assert.equal(resumed.status, "已完成", resumed.error);
    assert.equal(
      messages.findLast((x) => x.method === "thread/resume")?.params
        .approvalsReviewer,
      "user",
    );
    const full = await enable("full", id, manual.version);
    assert.notEqual(full.segment, g.segment);
    await send(full, "完全访问");
    const final = await end(id);
    assert.equal(final.status, "已完成", final.error);
    assert.equal(
      messages.findLast((x) => x.method === "thread/start")?.params.sandbox,
      "danger-full-access",
    );
    assert.equal(
      messages.findLast((x) => x.method === "turn/start")?.params
        .approvalPolicy,
      "never",
    );
    const read = await authorize(id, full.version);
    assert.equal(read.direct, undefined);
    assert.notEqual(read.segment, full.segment);
    await call({
      op: "chatAccessRevoke",
      id,
      projectId,
      version: read.version,
    });
    engine.releaseProjectAccess();
    assert.equal(fs.readFileSync(target, "utf8"), "user!!!");
  },
);

test(
  "当前工作区 · 授权后出现重叠写入则发轮前停止，关窗重开不会恢复完全访问",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const { enable, first, send, end, engine, call, messages } =
      await directFixture(t);
    const full = await enable("full");
    const nested = join(first, "sub");
    activeProjects.add(nested);
    let id: string;
    try {
      id = await send(full, "原件被占用");
      const turn = await end(id);
      assert.equal(turn.status, "失败");
      assert.match(turn.error ?? "", /仍在使用/);
      assert.ok(!messages.some((x) => x.method === "turn/start"));
    } finally {
      activeProjects.delete(nested);
    }
    engine.releaseProjectAccess();
    const history = await call({ op: "chatRead", id });
    assert.equal(history.thread.snapshot?.direct, "full");
    await assert.rejects(send({ ...full, id }, "旧权限失效"), /失效|授权/);
    const grant = await enable(undefined, id);
    assert.equal(grant.direct, "auto_review");
    assert.notEqual(grant.segment, full.segment);
    await send(grant, "继续工作");
    assert.equal((await end(id)).status, "已完成");
    assert.equal(
      messages.findLast((x) => x.method === "thread/start")?.params.sandbox,
      "workspace-write",
    );
  },
);

test(
  "当前工作区 · 兼容用户层的浏览器客户端摘要，项目注入和环境篡改仍被拒绝",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const { state, enable, messages, send, end } = await directFixture(t);
    const key = "NODE_REPL_TRUSTED_BROWSER_CLIENT_SHA256S";
    const hashes = "a".repeat(64) + "," + "B".repeat(64);
    state.trustedRoot = "";
    state.userEnv = { [key]: hashes };
    const grant = await enable();
    const id = await send(grant, "统计文件");
    const turn = await end(id);
    assert.equal(turn.status, "已完成", turn.error);
    assert(!JSON.stringify(messages).includes(hashes));
    const before = messages.filter(m => m.method === "thread/start").length;
    const invalid: Record<string, string>[] = [
      { [key]: "invalid" }, { [key]: hashes + "," },
      { [key]: hashes, PATH: "/unexpected" }, { [key]: hashes, NODE_OPTIONS: "unexpected" },
    ];
    for (const bad of invalid) {
      state.userEnv = bad;
      await assert.rejects(enable(), /环境变量/);
    }
    state.projectEnv = { [key]: hashes };
    state.userEnv = {};
    await assert.rejects(enable(), /环境变量/);
    state.userEnv = { [key]: hashes };
    await assert.rejects(enable(), /环境变量/);
    assert.equal(messages.filter(m => m.method === "thread/start").length, before);
  },
);

test(
  "项目只读 · 浏览器客户端摘要仅允许来自用户配置",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const { state, authorize } = await readFixture(t);
    const key = "NODE_REPL_TRUSTED_BROWSER_CLIENT_SHA256S";
    state.userEnv = { [key]: "a".repeat(64) };
    state.projectEnv = { [key]: "b".repeat(64) };
    await assert.rejects(authorize(), /环境变量/);
    state.projectEnv = {};
    await authorize();
  },
);

test(
  "当前工作区 · 只信任绑定的 Git 子目录，沿途明确拒绝仍阻断",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const { state, root, first, enable, messages } = await directFixture(t);
    fs.mkdirSync(join(root, ".git"));
    state.trustedRoot = "";
    state.deniedRoot = root;
    await assert.rejects(enable(), /信任设置存在冲突/);
    assert(!messages.some((x) => x.method === "thread/start"));
    state.deniedRoot = "";
    await enable();
    assert.deepEqual(state.sessionTrust, [first]);
  },
);

test(
  "当前工作区 · 新对话确认完全访问时允许 MCP 顺序变化，拒绝服务增减",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const { state, engine, select, messages } = await directFixture(t);
    const command = { ...select, approval: "full" as const };
    /** 模拟系统确认前后两次独立的配置读取，保持请求和授权票据配对。 */
    async function confirmWith(servers: string[]) {
      state.extraServers = ["beta", "alpha"];
      const { ticket } = (await engine.handle(command, "preview")) as { ticket: string };
      state.extraServers = servers;
      return engine.handle(command, "accept:" + ticket);
    }
    await assert.rejects(confirmWith(["alpha"]), /授权已失效/);
    await assert.rejects(confirmWith(["alpha", "beta", "gamma"]), /授权已失效/);
    const grant = (await confirmWith(["alpha", "beta"])) as ChatReadAccess;
    assert.equal(grant.direct, "full");
    assert.equal(grant.folderId, command.folderId);
    assert.ok(!messages.some((m) => m.method === "thread/start"));
  },
);

test(
  "当前工作区 · 信任冲突、会话参数丢失、越权参数及完全访问换票在建线程前拒绝",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const { state, enable, selection, select, engine, messages } =
      await directFixture(t);
    assert.equal(
      request.safeParse({ ...select, approval: "invalid" }).success,
      false,
    );
    await assert.rejects(
      engine.handle({ ...selection, approval: "full" }, "preview"),
      /仅当前工作区/,
    );
    const p = (await engine.handle(select, "preview")) as { ticket: string };
    await assert.rejects(
      engine.handle({ ...select, approval: "full" }, "accept:" + p.ticket),
      /失效/,
    );
    state.deniedRoot = state.trustedRoot;
    await assert.rejects(enable(), /信任设置存在冲突/);
    state.deniedRoot = "";
    state.omitSessionTrust = true;
    await assert.rejects(enable(), /未应用本次目录信任/);
    assert(!messages.some((x) => x.method === "thread/start"));
  },
);

for (const fault of [
  "wrongReviewer",
  "projectConflict",
  "configDrift",
  "changedProjectConfig",
  "extraSource",
] as const)
  test(
    "当前工作区 · 正文发送前阻断 " + fault,
    { skip: process.platform !== "darwin" },
    async (t) => {
      const f = await directFixture(t);
      const g = await f.enable();
      f.state[fault] = true;
      const id = await f.send(g, "不得发送");
      assert.equal((await f.end(id)).status, "失败");
      assert(!f.messages.some((x) => x.method === "turn/start"));
      assert.equal((await f.call({ op: "chatList" })).readAccess, undefined);
    },
  );

test(
  "当前工作区 · 人工审批系统确认、命令不入历史、重放及关窗后失效",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const { enable, state, send, engine, call, end } = await directFixture(t);
    const g = await enable("user");
    state.directCommand = true;
    const id = await send(g, "运行");
    /** 等待审批占位，不将窗口提供的参数当授权。 */
    async function preview() {
      for (let i = 0; i < 300; i++) {
        const r = await call({ op: "chatRead", id });
        const req = r.nativeReviews?.[0];
        if (req) {
          assert.equal(req.direct, true);
          assert(!JSON.stringify(req).includes("synthetic-command"));
          const q = {
            op: "chatNativeDecision" as const,
            id,
            turnId: req.turnId,
            nonce: req.nonce,
            file: 0,
          };
          const p = (await engine.handle(q, "preview")) as {
            ticket: string;
            detail: string;
            direct?: boolean;
          };
          assert(p.direct);
          assert.match(p.detail, /synthetic-command/);
          return () => engine.handle(q, "accept:" + p.ticket);
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw Error("未收到人工审批");
    }
    const accept = await preview();
    await accept();
    const done = await end(id);
    assert.equal(done.status, "已完成", done.error);
    assert.equal(done.nativeDecisions?.[0].decision, "已允许本次");
    assert(!JSON.stringify(done).includes("synthetic-command"));
    await assert.rejects(accept());
    await send({ ...g, id }, "再次运行");
    const late = await preview();
    engine.releaseProjectAccess();
    await assert.rejects(late());
    assert.deepEqual(state.nativeResults, [{ decision: "accept" }]);
  },
);

/** 独立 Git 真仓库，Codex 账号和系统确认使用替身，所有写操作仅作用于测试临时目录。 */
async function worktreeFixture(t: TestContext) {
  const f = await readFixture(t);
  f.state.trustedRoot = f.first;
  /** 对每次 Git 调用限制本机配置和身份，避免沿用用户签名、钩子或凭据。 */
  function git(cwd: string, ...args: string[]) {
    return childProcess
      .execFileSync(
        "/usr/bin/git",
        [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.invalid",
          "-c",
          "core.hooksPath=/dev/null",
          ...args,
        ],
        {
          cwd,
          encoding: "utf8",
          env: {
            HOME: f.root,
            PATH: "/usr/bin:/bin",
            GIT_CONFIG_NOSYSTEM: "1",
          },
        },
      )
      .trim();
  }
  git(f.first, "init", "-qb", "main");
  fs.writeFileSync(join(f.first, ".gitignore"), ".env\n");
  git(f.first, "add", ".");
  git(f.first, "commit", "-qm", "base");
  fs.writeFileSync(join(f.first, "local"), "staged");
  git(f.first, "add", "local");
  const target = { projectId: f.projectId, folderId: f.selection.folderId };
  const create = {
    op: "chatWorktree" as const,
    ...target,
    action: { kind: "create" as const },
  };
  /** 工作树变更必须经过主进程的私有预览和同一张票据。 */
  async function confirm(worktree?: string) {
    const q = worktree
      ? { ...create, action: { kind: "remove" as const, worktree } }
      : create;
    const p = (await f.engine.handle(q, "preview")) as {
      ticket: string;
      detail: string;
    };
    assert.ok(p.detail.includes(f.first));
    return () => f.engine.handle(q, "accept:" + p.ticket) as Promise<string>;
  }
  /** 每次读取都复查真实的工作树登记。 */
  async function list() {
    return f.call({ op: "chatWorktrees", ...target });
  }
  const tree = await (await confirm())();
  const path = (await list()).items.find((i) => i.id === tree)!.path;
  const selection = { ...f.selection, mode: "direct" as const, worktree: tree };
  /** 应用层以新确认票据绑定命令、目录和审批档。 */
  async function access(
    setup?: string,
    id?: string,
    version?: string,
    worktree: string | undefined = tree,
  ) {
    const q = {
      ...selection,
      setup,
      id,
      version,
      worktree: worktree || undefined,
    };
    const preview = (await f.engine.handle(q, "preview")) as {
      ticket: string;
      detail: string;
    };
    if (setup) assert.ok(preview.detail.includes(setup));
    return (await f.engine.handle(
      q,
      "accept:" + preview.ticket,
    )) as ChatReadAccess;
  }
  return { ...f, git, tree, path, access, confirm, list, target, create };
}

/** Git 登记核验和副本冻结涉及真实磁盘，等待本轮完成后再检查成果。 */
async function completedProjectTurn(
  f: Pick<Awaited<ReturnType<typeof readFixture>>, "call">,
  id: string,
) {
  const deadline = Date.now() + 10000;
  let done = (await f.call({ op: "chatRead", id })).turns.at(-1)!;
  while (done.status === "生成中" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    done = (await f.call({ op: "chatRead", id })).turns.at(-1)!;
  }
  assert.equal(done.status, "已完成", done.error);
  return done;
}

const macWorktree = { skip: process.platform !== "darwin" };
test(
  "轻量 Worktree · 分离检出、真实工作目录、脚本退出码、转回本地与重授权",
  macWorktree,
  async (t) => {
    const f = await worktreeFixture(t);
    const { path, git, tree, first, access, messages } = f;
    f.state.trustedRoot = "";
    assert.equal(git(path, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
    assert.equal(git(first, "branch", "--list"), "* main");
    assert.ok(!fs.existsSync(join(path, "local")));
    await assert.rejects(access("exit 9"), /退出码 9/);
    assert.ok(fs.existsSync(path));
    const g = await access("echo ok");
    assert.deepEqual(f.state.sessionTrust, [path]);
    assert.equal(g.path, path);
    assert.equal(g.worktree, tree);
    assert.equal(g.direct, "auto_review");
    const setup = messages.findLast((m) => m.method === "command/exec")!.params;
    assert.deepEqual(setup.sandboxPolicy, {
      type: "workspaceWrite",
      networkAccess: false,
      writableRoots: [path],
      excludeSlashTmp: true,
      excludeTmpdirEnvVar: true,
    });
    assert.equal(setup.cwd, path);
    f.state.developStep = (cwd) => {
      assert.equal(cwd, path);
      fs.writeFileSync(join(cwd, "new"), "result");
    };
    const id = await f.send(g, "编辑");
    const done = await completedProjectTurn(f, id);
    assert.equal(done.snapshot?.worktree, tree);
    assert.equal(
      messages.findLast((m) => m.method === "thread/start")!.params.cwd,
      path,
    );
    assert.equal(git(first, "diff", "--cached", "--name-only"), "local");
    assert.ok(!fs.existsSync(join(first, "new")));
    assert.match((await f.list()).items[0].changes!.join(","), /new/);
    const summary = { op: "chatGitSummary" as const, id, projectId: f.projectId, version: g.version };
    const worktree = await f.call(summary);
    assert.equal(worktree?.branch, git(path, "rev-parse", "HEAD").slice(0, 8));
    assert.deepEqual(worktree?.files, [{ status: "?", path: "new" }]);
    const local = await access(undefined, id, g.version, "");
    assert.equal(local.path, first);
    await assert.rejects(f.call(summary), /失效/);
    fs.writeFileSync(join(first, "新 文件.txt"), "内容不进入摘要");
    const changes = await f.call({ ...summary, version: local.version });
    assert.equal(changes?.branch, "main");
    assert.deepEqual(changes?.files, [{ status: "A", path: "local" }, { status: "?", path: "新 文件.txt" }]);
    assert.notEqual(g.segment, local.segment);
    await assert.rejects(f.send({ ...g, id }, "过期"), /失效/);
    f.engine.releaseProjectAccess();
    const resumed = await access(undefined, id);
    assert.equal(resumed.path, path);
    assert.equal(fs.readFileSync(join(path, "new"), "utf8"), "result");
    assert.equal(messages.filter((m) => m.method === "command/exec").length, 2);
  },
);

test(
  "轻量 Worktree · 伪造、换票、撤回信任及目录替换不能授予开发权限",
  macWorktree,
  async (t) => {
    const f = await worktreeFixture(t);
    assert(!request.safeParse({ ...f.create, path: f.first }).success);
    await assert.rejects(f.call(f.create), /桌面主窗口/);
    await assert.rejects(
      f.access(undefined, undefined, undefined, randomUUID()),
      /变化/,
    );
    await assert.rejects(
      f.engine.handle(
        { ...f.selection, mode: "direct", setup: "echo invalid" },
        "preview",
      ),
      /Worktree/,
    );
    const q = { ...f.selection, mode: "direct" as const, worktree: f.tree };
    const p = (await f.engine.handle(q, "preview")) as { ticket: string };
    await assert.rejects(
      f.engine.handle({ ...q, setup: "echo changed" }, "accept:" + p.ticket),
      /失效/,
    );
    f.state.deniedRoot = f.first;
    await assert.rejects(f.access(), /信任/);
    f.state.deniedRoot = f.path;
    await assert.rejects(f.access(), /信任/);
    f.state.deniedRoot = "";
    assert(
      !f.messages.some(
        (m) => m.method === "command/exec" || m.method === "thread/start",
      ),
    );
    fs.renameSync(f.path, f.path + "-saved");
    fs.symlinkSync(f.first, f.path);
    await assert.rejects(f.access(), /变化/);
    await assert.rejects(f.confirm(f.tree), /变化/);
    assert.equal(f.git(f.first, "diff", "--cached", "--name-only"), "local");
  },
);

test(
  "轻量 Worktree · 待确认期间新增忽略文件、未跟踪、已修改及活跃授权均禁止移除",
  macWorktree,
  async (t) => {
    const f = await worktreeFixture(t);
    await f.access();
    await assert.rejects(f.confirm(f.tree), /使用/);
    f.engine.releaseProjectAccess();
    for (const name of [".env", "draft", "src/示例.ts"]) {
      const file = join(f.path, name);
      const confirm = await f.confirm(f.tree);
      fs.writeFileSync(file, "keep");
      await assert.rejects(confirm(), /保留/);
      assert.equal(fs.readFileSync(file, "utf8"), "keep");
      if (name.startsWith("src")) fs.writeFileSync(file, "选中版本");
      else fs.unlinkSync(file);
    }
    f.git(f.path, "update-index", "--assume-unchanged", "src/示例.ts");
    await assert.rejects(f.confirm(f.tree), /跳过检查/);
    f.git(f.path, "update-index", "--no-assume-unchanged", "src/示例.ts");
    const remove = await f.confirm(f.tree);
    await remove();
    await assert.rejects(remove(), /变化/);
    assert.equal(fs.existsSync(f.path), false);
    assert.deepEqual((await f.list()).items, []);
  },
);

test(
  "轻量 Worktree · 切走后的分离提交仍受保护，建立分支保留后仅移除工作树",
  macWorktree,
  async (t) => {
    const { tree, git, first, path, confirm } = await worktreeFixture(t);
    fs.writeFileSync(join(path, "result"), "saved");
    git(path, "add", "result");
    git(path, "commit", "-qm", "detached");
    const tip = git(path, "rev-parse", "HEAD");
    await assert.rejects(confirm(tree), /保留的提交/);
    git(path, "switch", "--detach", "-q", "main");
    await assert.rejects(confirm(tree), /保留的提交/);
    git(path, "branch", "saved", tip);
    await (
      await confirm(tree)
    )();
    assert.equal(git(first, "rev-parse", "saved"), tip);
    assert.equal(git(first, "show", "saved:result"), "saved");
    assert.equal(git(first, "diff", "--cached", "--name-only"), "local");
  },
);

test(
  "轻量 Worktree · 指定起始分支只取提交，确认期间分支移动即失效，拒绝非法参数",
  macWorktree,
  async (t) => {
    const f = await worktreeFixture(t);
    const { first, git, engine } = f;
    git(first, "branch", "topic");
    git(first, "commit", "-qm", "next");
    const q = {
      ...f.create,
      action: { kind: "create" as const, branch: "topic" },
    };
    assert.deepEqual((await f.list()).branches, ["main", "topic"]);
    await assert.rejects(
      engine.handle(
        { ...q, action: { ...q.action, branch: "--help" } },
        "preview",
      ),
      /起始分支/,
    );
    const p = (await engine.handle(q, "preview")) as { ticket: string };
    const id = await engine.handle(q, "accept:" + p.ticket);
    const item = (await f.list()).items.find((i) => i.id === id)!;
    assert.equal(item.head, git(first, "rev-parse", "topic"));
    assert.notEqual(item.head, git(first, "rev-parse", "HEAD"));
    assert.equal(git(item.path, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
    const p2 = (await engine.handle(q, "preview")) as { ticket: string };
    git(first, "branch", "-f", "topic", "HEAD");
    await assert.rejects(engine.handle(q, "accept:" + p2.ticket), /变化/);
    assert.equal((await f.list()).items.length, 2);
  },
);

test(
  "M3.3 兼容 · 桌面来源名可含空格，不能把后续字段当作已验证的 CLI 版本",
  macWorktree,
  async (t) => {
    const f = await directFixture(t);
    f.state.userAgent =
      "Codex Desktop/0.180.0-alpha.5.1 (Mac OS) async_hub/0.1.0";
    const grant = await f.enable();
    assert.equal(grant.direct, "auto_review");
    f.engine.releaseProjectAccess();
    for (const ua of [
      "Codex Desktop/0.181.0 tool/0.180.0-alpha.5.1",
      "unknown (Mac OS) tool/0.180.0-alpha.5.1",
      "test/0.180.0-alpha.5.1/extra",
    ]) {
      f.state.userAgent = ua;
      await assert.rejects(f.enable(), /已验证的 macOS Codex CLI/);
    }
  },
);

test(
  "M3.3 兼容 · 工作树互切、分叉、撤权和重开均不继承另一目录的执行权限",
  macWorktree,
  async (t) => {
    const f = await worktreeFixture(t);
    const first = await f.access();
    const id = await f.send(first, "第一棵树");
    const turn = await completedProjectTurn(f, id);
    const fork = await f.call({
      op: "chatFork",
      id,
      turnId: turn.id,
      before: false,
    });
    const branch = await f.call({ op: "chatRead", id: fork });
    assert.equal(branch.thread.snapshot, undefined);
    assert.equal(branch.turns[0].snapshot?.worktree, f.tree);
    await assert.rejects(f.send({ ...first, id: fork }, "越权"), /失效/);
    const second = await (await f.confirm())();
    const next = await f.access(undefined, id, first.version, second);
    assert.notEqual(next.segment, first.segment);
    assert.notEqual(next.path, first.path);
    await assert.rejects(f.send({ ...first, id }, "旧版"), /失效/);
    await f.send(next, "第二棵树");
    const done = await completedProjectTurn(f, id);
    assert.equal(done.snapshot?.worktree, second);
    assert.equal(
      f.messages.findLast((x) => x.method === "thread/start")?.params.cwd,
      next.path,
    );
    assert.equal(
      f.messages.filter((x) => x.method === "thread/resume").length,
      0,
    );
    f.engine.releaseProjectAccess();
    await assert.rejects(f.send(next, "重开"), /失效/);
    await (
      await f.confirm(second)
    )();
    await assert.rejects(f.access(undefined, id, undefined, second), /已变化/);
    assert.equal((await f.call({ op: "chatRead", id })).turns.length, 2);
    assert.equal((await f.access(undefined, id)).path, first.path);
  },
);

test(
  "M3.3 兼容 · 初始化取消、超时、存储锁及断线不重放，不回显脚本输出",
  macWorktree,
  async (t) => {
    const f = await worktreeFixture(t);
    const request = {
      ...f.selection,
      mode: "direct" as const,
      worktree: f.tree,
      setup: "echo cancel",
    };
    const preview = (await f.engine.handle(request, "preview")) as {
      ticket: string;
    };
    assert.equal(
      await f.engine.handle(request, "cancel:" + preview.ticket),
      null,
    );
    await assert.rejects(
      f.engine.handle(request, "accept:" + preview.ticket),
      /失效/,
    );
    assert.equal(
      f.messages.filter((x) => x.method === "command/exec").length,
      0,
    );
    await assert.rejects(f.access("sleep 120"), /124.*超时/);
    await assert.rejects(f.access("pnpm install --offline"), (error: Error) => {
      assert.match(error.message, /pnpm.*锁/);
      assert.doesNotMatch(error.message, /私密输出/);
      return true;
    });
    f.state.disconnectSetup = true;
    await assert.rejects(f.access("echo once"), /本机 Codex 连接已中断/);
    assert.equal(
      f.messages.filter((x) => x.method === "command/exec").length,
      3,
    );
    assert(!f.messages.some((x) => x.method === "thread/start"));
    f.state.disconnectSetup = false;
    assert.equal((await f.access()).path, f.path);
    assert.equal(
      f.messages.filter((x) => x.method === "command/exec").length,
      3,
    );
  },
);

test(
  "M3.3 兼容 · 受控副本与当前工作区切换后各自保留版本和实际目录",
  macWorktree,
  async (t) => {
    const f = await directFixture(t);
    const file = "src/示例.ts";
    const original = join(f.first, file);
    /** 同一会话重新确认副本时，沿用原先保存的开发版本。 */
    async function copy(id?: string, version?: string) {
      const q = { ...f.selection, id, version, mode: "develop" as const };
      const p = (await f.engine.handle(q, "preview")) as { ticket: string };
      return (await f.engine.handle(q, "accept:" + p.ticket)) as ChatReadAccess;
    }
    const draft = await copy();
    f.state.developStep = (cwd) => {
      assert.notEqual(cwd, f.first);
      fs.writeFileSync(join(cwd, file), "副本");
    };
    const id = await f.send(draft, "在副本内编辑");
    assert.equal(
      (await completedProjectTurn(f, id)).snapshot?.development?.revision,
      1,
    );
    assert.equal(fs.readFileSync(original, "utf8"), "选中版本");
    const direct = await f.enable("user", id, draft.version);
    assert.notEqual(draft.segment, direct.segment);
    f.state.developStep = (cwd) => {
      assert.equal(cwd, f.first);
      fs.writeFileSync(join(cwd, file), "原件");
    };
    await f.send(direct, "在真实目录编辑");
    assert.equal((await completedProjectTurn(f, id)).snapshot?.direct, "user");
    const restored = await copy(id, direct.version);
    assert.notEqual(restored.segment, direct.segment);
    assert.equal(restored.development?.revision, 1);
    f.state.developStep = (cwd) => {
      assert.notEqual(cwd, f.first);
      assert.equal(fs.readFileSync(join(cwd, file), "utf8"), "副本");
    };
    await f.send(restored, "核对副本");
    await completedProjectTurn(f, id);
    assert.equal(fs.readFileSync(original, "utf8"), "原件");
  },
);

test("桌面偏好 · 首次生成默认静默，完成与失败按类别发送固定通知，钩子不含正文", async (t) => {
  const { host, engine, call, provider, queue, db, end } = fixture(t);
  const notices: unknown[][] = [],
    banners: string[] = [];
  host.notify = (...args) => {
    notices.push(args);
  };
  host.refresh = () => {};
  host.hook = (event) => banners.push(event);
  const choice = await provider();
  queue.push(answer(), answer(), new Response("failure", { status: 403 }));
  const send = { op: "chatSend" as const, choice, input };
  const id = await call(send);
  await end(id);
  assert.equal(notices.length, 0);
  const evidence = (await engine.handle({
    op: "modelEvidence",
  })) as import("../../packages/protocol/src").ModelEvidence[];
  assert.equal(evidence[0].model, choice.model);
  assert(!evidence[0].image && !evidence[0].read);
  assert(!JSON.stringify(evidence).includes(input.text));
  await engine.handle({
    op: "pref",
    data: { chatComplete: "background", chatFailure: "always", hooks: { complete: "record" } },
  });
  await engine.handle({ op: "pref", data: { hooks: { failure: "banner" } } });
  await call({ ...send, id });
  await end(id);
  await call({ ...send, id });
  await end(id);
  assert.deepEqual(notices, [
    ["chat:" + id, "对话生成完成", true],
    ["chat:" + id, "对话生成失败", false],
  ]);
  assert.deepEqual(banners, ["failure"]);
  const rows = (await engine.handle({
    op: "hookLog",
  })) as import("../../packages/protocol/src").HookEntry[];
  assert.deepEqual(
    rows.map((r) => r.event),
    ["failure", "complete"],
  );
  assert(!JSON.stringify(rows).includes(input.text));
  assert.deepEqual(await engine.handle({ op: "hookLog", clear: true }), []);
  await call({ op: "chatUpdate", id, data: { archived: true } });
  assert(db.chatThread(id).archivedAt);
  await call({ op: "chatUpdate", id, data: { archived: false } });
  assert.equal(db.chatThread(id).archivedAt, undefined);
  db.setPrefs({ ...db.settings(), alerts: false });
  queue.push(answer());
  await call(send).then(end);
  assert.equal(notices.length, 2);
});

test("桌面偏好 · 优先引导只发送匹配的本机轮次，兼容队列不会重复发送", async (t) => {
  const { provider, call, db, end } = fixture(t);
  const { state, messages } = mockCodex(t);
  const choice = await provider(local);
  state.hold = true;
  const send = { op: "chatSend" as const, choice, input };
  const id = await call(send);
  const queueAfter = db.chatTurns(id)[0].id;
  const read = () => call({ op: "chatRead", id });
  await call({ ...send, id, queueAfter });
  for (let i = 0; i < 100 && !(await read()).queue?.items[0].steerable; i++) await tick();
  const first = (await read()).queue!.items[0];
  assert(first.steerable);
  assert.equal((await read()).steerReady, false);
  await call({ op: "chatQueue", action: "remove", item: first.id, id,version:(await read()).queue!.version });
  assert.equal((await read()).steerReady, true);
  db.setPrefs({ ...db.settings(), followUpMode: "steer" });
  await call({ ...send, id, queueAfter, input: { text: "补充", files: [] } });
  assert.equal((await end(id)).input.text, input.text + "\n\n补充");
  assert.equal((await read()).queue, undefined);
  assert.equal(messages.filter((m) => m.method === "turn/start").length, 1);
});

test("桌面存储 · 工作树登记、只读检查与忽略文件保护", macWorktree, async (t) => {
  const f = await worktreeFixture(t);
  const report = () =>
    f.engine.handle({ op: "diskReport" }) as Promise<import("../../packages/protocol/src").DiskReport>;
  const tree = (await report()).trees.find((item) => item.id === f.tree)!;
  assert.equal(tree.target?.projectId, f.projectId);
  assert.equal(tree.path, f.path);
  assert(tree.usage?.bytes);
  const check = () =>
    f.engine.handle({ op: "treeCheck", ...f.target, worktree: f.tree }) as Promise<{
      blocked?: string;
    }>;
  const remove = await f.confirm(f.tree);
  assert.equal((await check()).blocked, undefined);
  fs.writeFileSync(join(f.path, ".env"), "synthetic");
  assert.match((await check()).blocked!, /忽略文件/);
  fs.writeFileSync(join(f.path, "draft"), "synthetic");
  fs.writeFileSync(join(f.path, "src", "示例.ts"), "synthetic");
  const { blocked } = await check();
  for (const why of ["已修改文件", "未跟踪文件", "忽略文件"]) assert(blocked?.includes(why));
  await assert.rejects(remove(), /忽略文件/);
  assert(fs.existsSync(f.path));
  assert(!JSON.stringify(await report()).includes("synthetic"));
});

test("对话派发 · 引导写出后中断，重开保留原文、暂停并不继承引导",async t=>{
  const first=await accountBindingFixture(t);
  const {messages,choice,state,file}=first;
  state.hold=true;
  state.holdSteer=true;
  const id=await first.call({op:"chatSend",choice,input});
  const turnId=first.db.chatTurns(id)[0].id;
  await first.call({op:"chatSend",id,choice,input:{text:"补充",files:[]},queueAfter:turnId});
  /** 查询首个引擎尚在生成的轮次和引导状态。 */
  const read=()=>first.call({op:"chatRead",id});
  for(let i=0;i<120&&!(await read()).queue!.items[0].steerable;i++)await tick();
  const queue=(await read()).queue!;
  await first.call({op:"chatQueue",action:"steer",id,turnId,item:queue.items[0].id,version:queue.version});
  assert.equal((await read()).queue?.pending,queue.items[0].id);
  first.engine.close();
  const second=fixture(t,file);
  const after=await second.call({op:"chatRead",id});
  assert.match(after.queue!.paused!,/引导结果待核对/);
  assert.equal(after.queue!.pending,undefined);
  assert.equal(after.queue!.items[0].steerable,false);
  assert.equal(after.turns[0].input.text,input.text);
  const taken=await second.call({op:"chatQueueTake",id,item:queue.items[0].id,version:after.queue!.version});
  assert.deepEqual(taken.input,{text:"补充",files:[]});
  assert.equal(messages.filter(m=>m.method==="turn/steer").length,1);
  assert.equal(messages.filter(m=>m.method==="turn/start").length,1);
});

test("对话派发 · 队列持久化失败不清空输入，受控附件不进列表或凭据，损坏时拒发",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"hub-queue-files-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,"hub.sqlite");
  const first=fixture(t,file);
  const choice=await first.provider({token:randomUUID()});
  first.queue.push(new Response(new ReadableStream()));
  const id=await first.call({op:"chatSend",choice,input});
  const turn=first.db.chatTurns(id)[0].id;
  const proof=new DatabaseSync(file);
  const data=Buffer.from("只在已提交附件中保存").toString("base64");
  const send={op:"chatSend" as const,id,choice,queueAfter:turn,input:{text:"附件",files:[{type:"image/png" as const,name:"fixture.png",data}]}};
  proof.exec("CREATE TRIGGER full_disk BEFORE INSERT ON chat_outbox BEGIN SELECT RAISE(ABORT,'full'); END");
  await assert.rejects(first.call(send));
  assert.equal((await first.call({op:"chatRead",id})).queue,undefined);
  proof.exec("DROP TRIGGER full_disk");
  await first.call(send);
  await first.call(send);
  const body=String(proof.prepare("SELECT data FROM chat_outbox").get()?.data);
  assert(!body.includes(first.db.chatProviders()[0].cipher!));
  assert(!body.includes(data));
  first.engine.close();
  const second=fixture(t,file);
  /** 重新从启动后的库读取队列，避免误用关闭前的对象。 */
  const read=()=>second.call({op:"chatRead",id});
  const queue=(await read()).queue!;
  assert.equal(JSON.stringify(queue).includes(data),false);
  const taken=await second.call({op:"chatQueueTake",id,item:queue.items[1].id,version:queue.version});
  assert.deepEqual(taken.input,send.input);
  assert.equal((await read()).queue!.items.length,2);
  const confirm={op:"chatQueue",id,item:queue.items[1].id,action:"remove",version:taken.queueVersion} as const;
  await assert.rejects(second.call({...confirm,version:queue.version}),/已变化/);
  await assert.rejects(second.call({...confirm,id:randomUUID()}),/已变化/);
  await second.call(confirm);
  await assert.rejects(second.call(confirm),/已变化/);
  proof.prepare("UPDATE chat_outbox_files SET data='[]'").run();
  const version=(await read()).queue!.version;
  await second.call({op:"chatQueue",id,item:queue.items[0].id,version,action:"resume"});
  assert.match((await read()).queue!.paused!,/附件已变化/);
  assert.equal(second.seen.length,0);
  await second.call({op:"chatQueue",id,item:queue.items[0].id,version:(await read()).queue!.version,action:"remove"});
  assert.equal(proof.prepare("SELECT count(*) n FROM chat_outbox_files").get()?.n,0);
  proof.close();
});

test("对话派发 · 密钥换绑不会把暂停队列发给新账号",async t=>{
  const f=fixture(t);
  const choice=await f.provider({token:randomUUID()});
  f.queue.push(new Response(new ReadableStream()));
  const id=await f.call({op:"chatSend",choice,input});
  const turnId=f.db.chatTurns(id)[0].id;
  await f.call({op:"chatSend",id,choice,input,queueAfter:turnId});
  await f.call({op:"chatStop",id,turnId});
  const before=f.seen.length;
  await f.call({op:"chatSaveProvider",data:{...base,id:choice.providerId,token:randomUUID()}});
  /** 复核更换模型密钥后留在原会话中的暂停原因。 */
  const read=()=>f.call({op:"chatRead",id});
  const queue=(await read()).queue!;
  await f.call({op:"chatQueue",id,item:queue.items[0].id,version:queue.version,action:"resume"});
  assert.match((await read()).queue!.paused!,/接收方、账号或项目已变化/);
  assert.equal(f.seen.length,before);
});

test("对话同步 · 31 轮同毫秒问答在搜索、分支、导出、整理和模型历史中不受时间线分页限制",async t=>{
 const {db,call,engine,provider,queue,seen,end}=fixture(t);
 const choice=await provider();
 const thread=randomUUID();
 db.putChatThread({id:thread,choice,pinned:false,archived:false,title:"跨功能",updated:1});
 const ids=Array.from({length:31},()=>randomUUID());
 for(const [i,id] of ids.entries())db.putChatTurn(thread,{time:1,id,choice,providerName:"本机",status:"已完成",input:{text:"原话第"+(i+1)+"轮",files:[]},reply:"回复第"+(i+1)+"轮"});
 const page=await call({op:"chatRead",id:thread,page:{}});
 assert.equal(page.turns.length,12);
 assert.equal(page.turns.some(t=>t.id===ids[0]),false);
 assert.deepEqual(await call({op:"chatSearch",query:"回复第1轮"}),[thread]);
 const branch=await call({op:"chatFork",id:thread,turnId:ids[15],before:false});
 assert.deepEqual(db.chatTurns(branch).map(t=>t.id),ids.slice(0,16));
 const {capturePortable}=await import("../../apps/engine/src/data/portable-history");
 const pack=JSON.stringify(capturePortable(db,["chat"],"1.0.0",Date.now()));
 for(const i of [1,17,31])assert.ok(pack.includes("原话第"+i+"轮"));
 const draft=await engine.handle({op:"draftManual",thread,requestId:randomUUID(),goal:"保留全历史",localTurns:ids}) as {sources:{turn:string}[]};
 assert.deepEqual(draft.sources.map(x=>x.turn),ids);
 queue.push(answer("就绪"));
 await call({op:"chatSend",id:thread,choice,input});
 assert.equal((await end(thread)).status,"已完成");
 assert.equal(seen.length,1);
 for(const i of [1,17,31])assert.ok(JSON.stringify(seen[0].body).includes("回复第"+i+"轮"));
});

test("轮次采集 · 真实执行锁中分离原有行、并行编辑和错误线程事件",{skip:process.platform!=="darwin"},async t=>{
 const {state,db,first,send,end,call,enable}=await directFixture(t);
 const a=join(first,"A.ts"), b=join(first,"B.ts");
 fs.writeFileSync(a,"已有的修改\n旧值\n");
 fs.writeFileSync(b,"另一份改动\n");
 state.developStep=()=>{
   fs.writeFileSync(a,"已有的修改\n新值\n");
   fs.appendFileSync(b,"手工追加\n");
 };
 const item={id:"changed",type:"fileChange",status:"completed",changes:[{path:a,kind:{type:"update"},diff:"@@ -2 +2 @@\n-旧值\n+新值\n"}]};
 state.events=[
   {method:"item/started",params:{item:{...item,status:"inProgress"}}},
   {method:"item/completed",params:{item}},
   {method:"item/completed",params:{item}},
   {method:"item/completed",params:{threadId:randomUUID(),item:{...item,id:"stale",changes:[{...item.changes[0],path:b}]}}},
 ];
 const g=await enable();
 const id=await send(g,"应用修改");
 const turn=await end(id);
 assert.equal(turn.status,"已完成",turn.error);
 const report=db.changes.record(id,turn.id)!;
 assert.deepEqual(report.files.map(f=>[f.path,f.evidence]),[["A.ts","本轮改动"],["B.ts","期间观察到"]]);
 assert.notEqual(report.files[0].before.hash,report.files[0].after.hash);
 assert(!JSON.stringify(report).includes("已有的修改"));
 assert(!JSON.stringify(report).includes(first));
 const history=await call({op:"chatRead",id,page:{}});
 assert.equal(history.turns[0].changes?.confirmed,1);
 assert.equal(history.turns[0].changes?.observed,1);
 assert.equal(db.chatTurns(id)[0].changes,undefined);
 assert.equal(db.changes.record(randomUUID(),turn.id),undefined);
 const q={op:"chatTurnDiff" as const,id,turn:turn.id,version:g.version,projectId:g.projectId};
 const list=await call(q);
 assert.equal(list.kind,"list");
 assert(!JSON.stringify(list).includes("已有的修改"));
 const read={...q,detail:{index:0,attempt:report.attempt,pair:"turn" as const}};
 fs.writeFileSync(a,"现在已被改动");
 const result=await call(read);
 assert(result.kind==="detail");
 assert.equal(result.before?.text,"已有的修改\n旧值\n");
 assert.equal(result.after?.text,"已有的修改\n新值\n");
 assert(!request.safeParse({...q,path:a}).success);
 await assert.rejects(call({...read,detail:{...read.detail,attempt:randomUUID()}}),/变化/);
 await call({op:"chatAccessRevoke",id,version:g.version,projectId:g.projectId});
 await assert.rejects(call(read),/失效/);
});

/** 仅在临时项目生成开发轮次，保留真实的原生写入器和文件身份。 */
async function turnWriteFixture(t:TestContext,kept=true){
 const f=await directFixture(t);
 const {state,db,engine,first,send,end,call,select}=f;
 const a=join(first,"A.ts"),b=join(first,"B.ts");
 fs.writeFileSync(a,"已有未提交行\nA0\n");
 fs.writeFileSync(b,"B 原有修改\n");
 const m={...select,...(kept&&{keepChanges:true as const})};
 const {ticket,detail}=await engine.handle(m,"preview") as {ticket:string;detail:string};
 if(kept)assert.match(detail,/保留.*快照/);
 const grant=await engine.handle(m,"accept:"+ticket) as ChatReadAccess;
 state.developStep=()=>{fs.writeFileSync(a,"已有未提交行\nA1\n");fs.appendFileSync(b,"B 手工修改\n")};
 state.events=[{method:"item/completed",params:{item:{id:"changed",type:"fileChange",status:"completed",changes:[
   {path:a,kind:{type:"update"},diff:"@@ -2 +2 @@\n-A0\n+A1\n"}
 ]}}}];
 const id=await send(grant,"修改测试文件");
 const turn=await end(id);
 assert.equal(turn.status,"已完成",turn.error);
 const report=db.changes.record(id,turn.id)!;
 assert.equal(report.summary.confirmed,1);
 const target={id,turn:turn.id,version:grant.version,projectId:f.projectId};
 const undo={op:"chatTurnApply" as const,...target,direction:"undo" as const,attempt:report.attempt,index:0};
 /** 模拟主进程确认回执。预览信息必须精确到文件且不包含正文。 */
 async function preview(command:Extract<ChatRequest,{op:"chatTurnApply"}>=undo){
   const result=await engine.handle(command,"preview") as {ticket:string;detail:string};
   assert.match(result.detail,/A.ts/);
   assert.doesNotMatch(result.detail,/已有未提交行|B.ts/);
   return result.ticket;
 }
 /** 查询当前可选方向，避免根据按钮点击推断操作结果。 */
 const read=()=>call({op:"chatTurnDiff",...target,detail:{index:0,pair:"turn",attempt:report.attempt}});
 return {...f,preview,read,undo,a,b};
}
test("轮次撤销 · 保留用户原有行与并发改动，取消、重放、重做及后续冲突",{skip:process.platform!=="darwin"},async t=>{
 const {engine,call,undo,preview,read,a,b}=await turnWriteFixture(t);
 const detail=await read();
 assert(detail.kind==="detail"&&detail.restore==="undo");
 assert(!request.safeParse({...undo,approve:true}).success);
 await assert.rejects(call(undo),/桌面主窗口/);
 await assert.rejects(engine.handle({...undo,index:1},"preview"),/完整文件事件/);
 const cancelled=await preview();
 await engine.handle(undo,"cancel:"+cancelled);
 await assert.rejects(engine.handle(undo,"accept:"+cancelled),/失效/);
 assert.equal(fs.readFileSync(a,"utf8"),"已有未提交行\nA1\n");
 const ticket=await preview();
 await engine.handle(undo,"accept:"+ticket);
 assert.equal(fs.readFileSync(a,"utf8"),"已有未提交行\nA0\n");
 assert.equal(fs.readFileSync(b,"utf8"),"B 原有修改\nB 手工修改\n");
 await assert.rejects(engine.handle(undo,"accept:"+ticket),/失效/);
 await assert.rejects(preview(),/失效/);
 const after=await read();
 assert(after.kind==="detail"&&after.restore==="redo");
 const redo={...undo,direction:"redo" as const};
 await engine.handle(redo,"accept:"+await preview(redo));
 assert.equal(fs.readFileSync(a,"utf8"),"已有未提交行\nA1\n");
 const stale=await preview();
 fs.appendFileSync(a,"后来编辑\n");
 await assert.rejects(engine.handle(undo,"accept:"+stale),/冲突|阻止覆盖/);
 await assert.rejects(preview(),/冲突|阻止覆盖/);
 assert(fs.readFileSync(a,"utf8").endsWith("后来编辑\n"));
 assert.equal(fs.readFileSync(b,"utf8"),"B 原有修改\nB 手工修改\n");
 assert.deepEqual(await call({op:"chatRecoveryList"}),[]);
});
for(const mode of ["同内容替换","换成链接","改权限","撤权","未保留快照","正在开发"] as const)
 test("轮次撤销 · 阻止"+mode,{skip:process.platform!=="darwin"},async t=>{
  const {engine,call,undo,preview,a,b,first}=await turnWriteFixture(t,mode!=="未保留快照");
  if(mode==="未保留快照"){await assert.rejects(preview(),/保留快照/);return}
  const ticket=await preview();
  if(mode==="撤权")await call({op:"chatAccessRevoke",id:undo.id,projectId:undo.projectId,version:undo.version});
  if(mode==="改权限")fs.chmodSync(a,0o400);
  if(mode==="正在开发")activeProjects.add(first);
  if(mode==="同内容替换"){fs.renameSync(a,a+".bak");fs.writeFileSync(a,fs.readFileSync(a+".bak"))}
  if(mode==="换成链接"){fs.unlinkSync(a);fs.symlinkSync(b,a)}
  try{await assert.rejects(engine.handle(undo,"accept:"+ticket),/失效|冲突|使用|阻止覆盖/)}
  finally{activeProjects.delete(first)}
  if(mode==="换成链接")assert(fs.lstatSync(a).isSymbolicLink());
  else assert.equal(fs.readFileSync(a,"utf8"),"已有未提交行\nA1\n");
  assert.equal(fs.readFileSync(b,"utf8"),"B 原有修改\nB 手工修改\n");
 });
test("轮次撤销 · 交换后丢失响应，重启通过原恢复页核验并恢复原件",{skip:process.platform!=="darwin"},async t=>{
 const {host,engine,root,a,b,undo,preview}=await turnWriteFixture(t);
 const addon=createRequire(join(process.cwd(),"package.json"))(host.patchAddon!) as {step:import("../../apps/engine/src/development/project-write-files").WriteStep};
 const step=addon.step;
 const previous=fs.lstatSync(a).ino;
 const stub=t.mock.method(addon,"step",(...args:Parameters<typeof step>)=>{
   const result=step(...args);
   return args[0]===1?false:result;
 });
 await assert.rejects(engine.handle(undo,"accept:"+await preview()),/待恢复回写/);
 stub.mock.restore();
 engine.releaseProjectAccess();
 assert.equal(fs.readFileSync(a,"utf8"),"已有未提交行\nA0\n");
 const reopened=fixture(t,join(root,"data","temp.sqlite"));
 const [review]=await reopened.call({op:"chatRecoveryList"});
 assert.equal(review.status,"待恢复",review.note);
 assert.match(review.note??"",/撤销/);
 assert.equal(review.count,1);
 assert(!JSON.stringify(review).includes("A1"));
 await assert.rejects(reopened.call({op:"chatDelete",id:undo.id}),/待恢复/);
 const action={op:"chatRecoverWrite" as const,batch:review.batch,action:"restore" as const};
 const {ticket}=await reopened.engine.handle(action,"preview") as {ticket:string};
 await reopened.engine.handle(action,"accept:"+ticket);
 assert.equal(fs.readFileSync(a,"utf8"),"已有未提交行\nA1\n");
 assert.equal(fs.lstatSync(a).ino,previous);
 assert.equal(fs.readFileSync(b,"utf8"),"B 原有修改\nB 手工修改\n");
 assert.deepEqual(await reopened.call({op:"chatRecoveryList"}),[]);
});

test("只读文件树 · 分页与变化拒绝、同名文件、单链接、目录边界与文件版本",async t=>{
 const f=projectFixture(t,true);
 const {call,first,second}=f;
 const {projectId,selected}=await f.create();
 const scope={projectId,folderId:selected[0]};
 const list={op:"chatSourceList" as const,scope};
 const read={op:"chatSourceRead" as const,scope,file:"src/示例.ts"};
 fs.mkdirSync(join(second,"src"));
 fs.writeFileSync(join(second,"src","示例.ts"),"第二个目录");
 fs.writeFileSync(join(first,".env"),"敏感");
 fs.mkdirSync(join(first,"child",".git"),{recursive:true});
 fs.writeFileSync(join(first,"child","hidden.ts"),"单独授权");
 fs.symlinkSync(join(second,"src"),join(first,"link"),"dir");
 fs.linkSync(join(second,"示例.ts"),join(first,"hard.ts"));
 fs.writeFileSync(join(first,"binary"),Buffer.from([1,0,2]));
 fs.writeFileSync(join(first,"oversize"),"1".repeat(131073));
 const group=await call(list);
 assert(!group.items.some(x=>x.name.includes("/")||["link",".env","child"].includes(x.name)));
 const src=group.items.find(x=>x.name==="src");
 assert(src?.dir);
 for(const file of ["../示例.ts","C:/test","src/./示例.ts","src//示例.ts","link/示例.ts",".env","/etc/hosts","NUL","file:meta","hard.ts","child/hidden.ts","binary","oversize"]){
   await assert.rejects(call({...read,file}));
 }
 await assert.rejects(call({...list,dir:"link"}));
 await assert.rejects(call({...list,dir:"child"}));
 const a=await call(read);
 assert.equal(a.text,"选中版本");
 assert.equal((await call({...read,scope:{projectId,folderId:selected[1]}})).text,"第二个目录");
 assert.equal((await call({...read,lines:{from:1,to:1},expected:a.version})).text,"选中版本");
 await assert.rejects(call({...read,lines:{from:1,to:2},expected:a.version}));
 fs.writeFileSync(join(first,read.file),"新版本");
 await assert.rejects(call({...read,expected:a.version}),/文件版本/);
 await assert.rejects(call({op:"chatSourceIDE",scope,expected:a.version,file:read.file,editor:"VS Code"}),/文件版本/);
 for(let i=0;i<165;i++)fs.writeFileSync(join(first,"src","file"+i+".ts"),"...");
 const page=await call({...list,dir:"src"});
 assert.equal(page.items.length,160);
 const rest=await call({...list,dir:"src",cursor:page.cursor});
 assert.equal(rest.items.length,6);
 fs.writeFileSync(join(first,"src/新建.ts"),"");
 await assert.rejects(call({...list,dir:"src",cursor:page.cursor}),/目录已变动/);
 const old=f.db.chatProjects().find(x=>x.id===projectId)!;
 f.db.putChatProject({...old,folders:[]});
 await assert.rejects(call(read),/目录/);
 assert(!request.safeParse({...read,content:"修改磁盘"}).success);
 assert(!request.safeParse({...list,dir:second}).success);
 assert.equal(fs.readFileSync(join(first,read.file),"utf8"),"新版本");
});

test("只读文件树 · 直接授权、工作树身份、降权后的旧页签与未发片段", {skip:process.platform!=="darwin"},async t=>{
 const {enable,call,projectId,choice,engine,db,first,end}=await directFixture(t);
 const access=await enable();
 const scope={projectId,folderId:access.folderId,grant:{version:access.version}};
 const read={op:"chatSourceRead" as const,scope,file:"src/示例.ts"};
 assert.equal((await call(read)).text,"选中版本");
 assert.equal((await call({op:"chatList"})).threads.length,0);
 await assert.rejects(call({...read,scope:{...scope,grant:{...scope.grant,worktree:randomUUID()}}}));
 await assert.rejects(call({...read,scope:{...scope,grant:{version:randomUUID()}}}));
 const file={type:"text" as const,data:"选中版本",name:"示例.ts · L1",folderId:access.folderId,sourceSegment:access.segment,slot:1,chip:true as const};
 const send={op:"chatProjectSend" as const,projectId,version:access.version,choice,input:{text:"只引用这一行",files:[file]}};
 await assert.rejects(engine.handle({...send,input:{...send.input,files:[{...file,sourceSegment:randomUUID()}]}},"desktop"),/源码片段/);
 const id=await engine.handle(send,"desktop") as string;
 const reply=await end(id);
 assert.equal(reply.status,"已完成",reply.error);
 assert(!JSON.stringify(db.chatTurns(id)).includes(access.version));
 await assert.rejects(call(read));
 const current={...read,scope:{...scope,grant:{id,version:access.version}}};
 assert.equal((await call(current)).text,"选中版本");
 await call({op:"chatAccessRevoke",projectId,id,version:access.version});
 await assert.rejects(call(current),/授权/);
 await assert.rejects(call({op:"chatSend",projectId,choice,input:send.input}),/源码片段/);
 assert.equal(fs.readFileSync(join(first,read.file),"utf8"),"选中版本");
});

test("请求台账 · 同一请求累计 100 再到 150，失败重试、后台追问、未知与目录更新各归其位",async t=>{
  const {call,provider,queue,end,seen,db}=fixture(t);
  const choice=await provider({modelOptions:[{id:"model-A",inputPrice:1,outputPrice:2}]});
  const send={op:"chatSend" as const,choice,input};
  const range={from:0,to:Date.now()+86400000};
  const query={op:"chatUsage" as const,range};
  const identity={id:"opaque-remote-value",model:"model-A"};
  queue.push(new Response("",{status:429}),stream(
    {...identity,choices:[{delta:{content:"已收到"}}],usage:{prompt_tokens:80,completion_tokens:20}},
    {...identity,choices:[{delta:{content:"。"},finish_reason:"stop"}],usage:{prompt_tokens:80,completion_tokens:70,prompt_tokens_details:{cached_tokens:20},completion_tokens_details:{reasoning_tokens:12},ignored:"私密数据"}},
  ),Response.json({choices:[{message:{content:"怎样验证？"},finish_reason:"stop"}],usage:{prompt_tokens:7,completion_tokens:3}}),answer());
  const thread=await call(send);
  const first=await end(thread);
  assert.equal(first.status,"失败");
  await call({...send,id:thread,retry:first.id,suggest:true});
  const retried=await end(thread);
  await tick();
  await call({...send,id:thread});
  await end(thread);
  assert.equal(seen.length,4);
  const report=await call(query);
  assert.equal(report.count,4);
  assert.equal(report.total,160);
  assert.equal(report.unknown,2);
  assert.equal(report.unpriced,2);
  assert.equal(new Set(report.rows.map(x=>x.id)).size,4);
  const retry=report.rows.find(x=>x.purpose==="重试")!;
  assert.equal(retry.total,150);
  assert.equal(retry.cacheRead,20);
  assert.equal(retry.reasoning,12);
  assert.equal(retry.usd,0.00022);
  assert(retry.remote);
  assert.equal(report.rows.find(x=>x.purpose==="后台追问")!.attempt,retry.attempt);
  assert.notEqual(report.rows.find(x=>x.state==="失败")!.attempt,retry.attempt);
  assert.doesNotMatch(JSON.stringify(report),/opaque-remote-value|私密数据|已收到|生成示例/);
  assert.equal((await call({...query,range:{thread,turn:retried.id}})).count,3);
  assert.equal((await call({...query,purpose:"后台追问"})).total,10);
  assert.equal((await call({...query,model:"model-B"})).count,0);
  assert.equal((await call({...query,range:{from:0,to:1}})).count,0);
  await call({op:"chatSaveProvider",data:{...base,id:choice.providerId,modelOptions:[{id:"model-A",inputPrice:500,outputPrice:800}]}});
  assert.deepEqual((await call(query)).rows.find(x=>x.id===retry.id)?.price,retry.price);
  assert.equal((await call(query)).usd,report.usd);
  assert.equal(db.chatTurns(thread).length,2);
  assert.equal(describeAction(query,report,false),undefined);
});

test("请求台账 · 只补本连接本凭据缺价，换号和未知价格不算免费",async t=>{
  const {call,provider,queue,end}=fixture(t);
  const choice=await provider({token:"test-key-in-memory"});
  const id=choice.providerId,query={op:"chatUsage" as const,range:{from:0,to:Date.now()+60000}};
  const modelOptions=[{id:choice.model,inputPrice:3,outputPrice:2}];
  queue.push(Response.json({model:"model-A",choices:[{message:{content:"完成"}}],usage:{prompt_tokens:1,completion_tokens:1}}));
  await end(await call({op:"chatSend",choice,input}));
  assert.equal((await call(query)).usd,undefined);
  await provider({name:"其他连接",modelOptions});
  assert.equal((await call(query)).usd,undefined);
  await call({op:"chatSaveProvider",data:{...base,id,token:"new-test-only",modelOptions}});
  assert.equal((await call(query)).usd,undefined);
  const next=await provider({name:"独立",token:"synthetic-new"});
  queue.push(Response.json({model:"model-B",choices:[{message:{content:"完成"}}],usage:{prompt_tokens:2,completion_tokens:1}}));
  await end(await call({op:"chatSend",choice:next,input}));
  await call({op:"chatSaveProvider",data:{...base,name:"独立",id:next.providerId,modelOptions}});
  assert.equal((await call(query)).usd,undefined);
  await call({op:"chatSaveProvider",data:{...base,name:"独立",id:next.providerId,modelOptions:[{...modelOptions[0],id:"model-B"}]}});
  const report=await call(query);
  assert.equal(report.usd,0.000008);
  assert.equal(report.unpriced,1);
  assert(report.rows.find(x=>x.reported==="model-B")?.price?.filled);
  assert.doesNotMatch(JSON.stringify(report),/new-test-only|synthetic-new|test-key/);
});

test("请求台账 · Codex 档位降级、原生与累计双路回放、同值不同请求及额度",async t=>{
  const {call,end,choice,state,providerId,messages}=await accountBindingFixture(t);
  state.noMcp=true;
  state.serviceTiers=[{id:"priority"}];
  const usage={inputTokens:85,outputTokens:15,cachedInputTokens:20,reasoningOutputTokens:6,totalTokens:100};
  const native={method:"rawResponse/completed",params:{responseId:"request-A",model:"first",serviceTier:"default",usage}};
  const observation={method:"thread/tokenUsage/updated",params:{tokenUsage:{last:usage,total:{totalTokens:5100}}}};
  state.events=[observation,native,native,{...native,params:{...native.params,responseId:"request-B"}},observation,
    {...observation,params:{tokenUsage:{last:usage,total:{totalTokens:5200}}}}];
  const thread=await call({op:"chatSend",choice:{...choice,speed:"fast"},input});
  const turn=await end(thread);
  assert.equal(turn.status,"已完成",turn.error);
  const result=await call({op:"chatUsage",range:{thread,turn:turn.id}});
  assert.equal(result.count,2);
  assert.equal(result.total,200);
  assert.equal(result.usd,undefined);
  assert.equal(new Set(result.rows.map(x=>x.remote)).size,2);
  assert(result.rows.every(x=>x.selectedTier==="快速"&&x.appliedTier==="标准"&&x.tierNote&&x.cacheRead===20&&x.reasoning===6));
  assert(!messages.some(x=>x.method==="account/rateLimits/read"));
  const reset=Math.floor(Date.now()/1000)+3600;
  state.quota={rateLimits:{primary:{usedPercent:83,resetsAt:reset,windowDurationMins:300},secondary:{usedPercent:50,resetsAt:1}}};
  const quota=await call({op:"chatQuota",id:providerId});
  assert.equal(quota.account,result.rows[0].account);
  assert.deepEqual(quota.windows,[{kind:"主窗口",minutes:300,used:83,reset:reset*1000}]);
  state.quota={};
  assert.deepEqual((await call({op:"chatQuota",id:providerId})).windows,[]);
});

test("请求台账 · 旧版单回执补齐编号，按项目分页与删除联动",async t=>{
  const {provider,call,db}=fixture(t);
  const choice=await provider(local);
  const id=randomUUID(),projectId=randomUUID();
  db.putChatProject({id:projectId,name:"临时项目",pinned:false});
  db.putChatThread({id,projectId,title:"临时会话",pinned:false,archived:false,updated:1,choice});
  const p=db.chatProviders()[0];
  for(let i=0;i<35;i++){
    const meter=db.usage.meter(p,choice,{purpose:"对话",thread:id,turn:randomUUID(),project:projectId},()=>10+i);
    await meter.track(new AbortController().signal,async observer=>{
      observer.start();
      observer.native({responseId:"request"+i},true);
      observer.native({tokenUsage:{last:{inputTokens:10,outputTokens:1},total:{totalTokens:100+i}}},false);
    });
  }
  const query={op:"chatUsage" as const,range:{from:0,to:100},project:projectId};
  const first=await call(query),second=await call({...query,offset:30});
  assert.equal(first.rows.length,30);
  assert.equal(second.rows.length,5);
  assert.equal(first.rows.at(-1)!.start,15);
  assert.equal(second.rows[0].start,14);
  assert.equal(second.total,385);
  assert.equal(first.total,second.total);
  assert.equal((await call({...query,project:randomUUID()})).count,0);
  await call({op:"chatDelete",id});
  assert.equal((await call(query)).count,0);
});

test("05b · 同名模型隔离原生能力，工作模式、账号和 CLI 变化后重读，历史不作为授权",async t=>{
  const {db,call,state,choice,providerId,data,a,b,provider}=await accountBindingFixture(t);
  state.inputModalities=["image","text"];
  state.serviceTiers=[{id:"priority"}];
  const query={op:"chatCodexEfforts" as const,id:providerId,details:{account:a.id}};
  const model=(await call(query)).find(m=>m.model===choice.model)!;
  assert.equal(model.runtime?.version,state.cliVersion);
  assert.equal(model.runtime?.managed,true);
  assert.equal(model.runtime?.image,true);
  assert(!JSON.stringify(model).includes(a.id));
  assert(!JSON.stringify(model).includes(a.root));
  const condition={model,catalogRead:true};
  const caps=modelCapabilities(choice,condition);
  assert.equal(caps.image.state,"支持");
  assert.equal(caps.speed.state,"支持");
  assert.equal(caps.question.state,"支持");
  assert.equal(caps.resume.state,"有条件");
  assert.equal(modelCapabilities(choice,{...condition,questions:false}).question.state,"不可用");
  const plan=modelCapabilities({...choice,mode:"plan"},{...condition,questions:false});
  assert.equal(plan.question.state,"支持");
  for(const ability of [plan.steer,plan.approval,plan.resume,plan.tools]) assert.equal(ability.state,"不可用");
  const gateway=await provider({name:"同名接口",models:[choice.model],protocol:"messages"});
  const http=modelCapabilities(gateway,condition);
  for(const ability of [http.speed,http.question,http.approval,http.resume,http.tools,http.steer]){
    assert.equal(ability.state,"不可用");
    assert.equal(ability.source,"messages");
  }
  assert.equal(http.image.state,"未验证");
  assert.match(modelRequestIssue({...gateway,effort:"high"},{})!,/自动/);
  assert.equal(modelCapabilities(choice,{...condition,project:"revoked"}).project.state,"不可用");
  if(process.platform==="darwin"){
    assert.equal(modelCapabilities(choice,{...condition,project:"write"}).project.state,"支持");
    assert.equal(modelCapabilities(choice,{...condition,project:"read"}).approval.state,"不可用");
  }
  state.cliVersion="0.181.0";
  state.serviceTiers=[];
  fs.writeFileSync(join(a.root,"config.toml"),"# new service");
  const next=(await call(query)).find(m=>m.model===choice.model)!;
  const changed=modelCapabilities(choice,{model:next});
  assert.equal(changed.project.state,"不可用");
  assert.equal(changed.speed.state,"不可用");
  assert.equal(next.runtime?.version,state.cliVersion);
  await call({op:"chatSaveProvider",data:{...data,id:providerId,codexAuthId:b.id}});
  const saved=(await call({op:"chatProviders"})).find(p=>p.id===providerId)!;
  assert(!matchesConnection(saved,choice));
  await assert.rejects(call({op:"chatSend",choice,input}),/重新选择/);
  await assert.rejects(call(query),/认证已变化/);
  query.details.account=b.id;
  await call(query);
  assert.equal(state.roots.at(-1),b.root);
  const auth=db.codexAccounts().find(row=>row.id===b.id)!;
  db.putCodexAccount({...auth,status:"未登录"});
  await assert.rejects(call(query),/认证不可用/);
  await assert.rejects(call({op:"chatSend",choice:{...choice,codexAuthId:b.id},input}),/认证不可用/);
});

test("05b · 自动档复核下架与图文声明，失败不提交、不改投，旧版无声明可恢复",async t=>{
 const {call,choice,state,messages,end,seen}=await accountBindingFixture(t);
 const send={op:"chatSend" as const,choice,input};
 state.retired=true;
 const first=await end(await call(send));
 assert.equal(first.status,"失败");
 assert.match(first.error!,/目录/);
 state.retired=false;
 state.inputModalities=["text"];
 const picture={...send,input:{...input,files:[{name:"样本.png",type:"image/png" as const,data:"YWJj"}]}};
 const failed=await end(await call(picture));
 assert.equal(failed.status,"失败");
 assert.match(failed.error!,/仅接收文字/);
 assert(!messages.some(m=>m.method==="turn/start"||m.method.startsWith("thread/")));
 assert.equal(seen.length,0);
 state.inputModalities=undefined;
 assert.equal((await end(await call(picture))).status,"已完成");
 assert.equal(messages.filter(m=>m.method==="turn/start").length,1);
});

test("06a · 核对锁定正文、偏好和手选记忆，版本变化不落轮次，已用清单不可重送", async (t) => {
  const {call, engine, queue, seen, end, provider} = fixture(t);
  const choice = await provider();
  await call({op:"templateSave",scope:"default",value:{...emptyTemplates.personal,automatic:true,extra:"采用简短回答"}});
  const memory = await engine.handle({op:"memoryPropose",data:{scope:"user",topic:"演练",text:"手动引用的原始记忆",origin:"本机测试",kind:"事实",expires:null,hard:false}}) as import("../../packages/protocol/src").MemoryItem;
  await engine.handle({op:"memoryChange",id:memory.id,revision:memory.revision,action:"确认"});
  const entry=(await call({op:"chatMentions",category:"记忆",query:"演练"})).items[0];
  const file=await call({op:"chatMentionRead",source:entry.source});
  const draft={choice,input:{text:"给我一个示例",files:[file]}};
  const list=await call({op:"chatMaterials",...draft});
  assert(list.stamp);
  assert.deepEqual(list.rows.filter(r=>r.state==="新增发送").map(r=>r.scope),["当前草稿","个人","个人记忆"]);
  assert.equal(seen.length,0);
  await assert.rejects(call({op:"chatSend",...draft,materials:list.stamp,input:{...draft.input,text:"已改变"}}),/清单已变化/);
  assert.equal((await call({op:"chatList"})).threads.length,0);
  const review=await call({op:"chatMaterials",...draft});
  assert(review.stamp);
  queue.push(answer("已答复"));
  const id=await call({op:"chatSend",...draft,materials:review.stamp});
  assert.equal((await end(id)).status,"已完成");
  assert.match(JSON.stringify(seen[0].body),/采用简短回答/);
  assert.match(JSON.stringify(seen[0].body),/手动引用的原始记忆/);
  await assert.rejects(call({op:"chatSend",...draft,materials:review.stamp}),/清单已变化/);
  const pending=await call({op:"chatMaterials",...draft,id});
  assert(pending.stamp);
  const active=(await engine.handle({op:"memoryList",scope:"user"}) as import("../../packages/protocol/src").MemoryView[]).find(i=>i.id===memory.id)!;
  await engine.handle({op:"memoryChange",id:memory.id,revision:active.revision,action:"过期"});
  const expired=await call({op:"chatMaterials",...draft,id});
  assert.equal(expired.stamp,undefined);
  assert(expired.issues.length);
  await assert.rejects(call({op:"chatSend",...draft,id,materials:pending.stamp}));
  assert.equal(seen.length,1);
});

test("06a · 同接收方历史仅折叠展示，分页外的问答与状态也参与复核", async t=>{
  const {call,provider,db,queue,seen,end}=fixture(t);
  const choice=await provider();
  queue.push(answer("最早答复"));
  const id=await call({op:"chatSend",choice,input});
  const first=await end(id);
  for(let i=1;i<=34;i++)db.putChatTurn(id,{...first,id:randomUUID(),time:first.time+i,reply:"第"+i+"条",status:i===11?"已停止":"已完成"});
  const draft={choice,id,input};
  const review=await call({op:"chatMaterials",...draft});
  assert(review.stamp);
  assert(review.rows.some(r=>r.title.includes("更早的 2 轮")&&r.state==="新增发送"));
  assert(review.rows.some(r=>r.title.includes("其他权限段 · 1 轮")&&r.state==="不发送"));
  db.putChatTurn(id,{...first,reply:"原轮次有修改"});
  await assert.rejects(call({op:"chatSend",...draft,materials:review.stamp}),/清单已变化/);
  const fresh=await call({op:"chatMaterials",...draft});
  queue.push(answer());
  await call({op:"chatSend",...draft,materials:fresh.stamp});
  await end(id);
  const payload=JSON.stringify(seen.at(-1)!.body);
  assert.match(payload,/原轮次有修改/);
  assert.match(payload,/第34条/);
  assert.doesNotMatch(payload,/第11条/);
});

test("06a · 绑定账号改换需再次核对，原生续聊只标检查点，预览无生成",async t=>{
  const {call,choice,data,b,providerId,messages,end}=await accountBindingFixture(t);
  const list=await call({op:"chatMaterials",choice,input});
  assert(list.stamp);
  assert.match(list.recipient,/个人/);
  await call({op:"chatSaveProvider",data:{...data,id:providerId,codexAuthId:b.id}});
  const next={...choice,codexAuthId:b.id};
  await assert.rejects(call({op:"chatSend",choice:next,input,materials:list.stamp}),/清单已变化/);
  const review=await call({op:"chatMaterials",choice:next,input});
  assert.match(review.recipient,/工作/);
  assert.equal(messages.filter(v=>v.method==="turn/start").length,0);
  const id=await call({op:"chatSend",choice:next,input,materials:review.stamp});
  const turn=await end(id);
  assert.equal(turn.status,"已完成",turn.error);
  const retained=await call({op:"chatMaterials",choice:next,input,id});
  assert(retained.rows.some(r=>r.state==="线程可能已有"));
  assert.equal(messages.filter(v=>v.method==="turn/start").length,1);
});

test("06a · 预览后撤销项目授权，旧授权及凭据不能降级到普通发送",{skip:process.platform!=="darwin"},async t=>{
  const {call,choice,projectId,authorize,send,end,engine,messages}=await readFixture(t);
  const g=await authorize();
  const id=await send(g,"基线提问");
  assert.equal((await end(id)).status,"已完成");
  const draft={id,projectId,choice,input,version:g.version};
  const list=await call({op:"chatMaterials",...draft});
  assert(list.stamp);
  assert(list.rows.some(r=>r.state==="按需读取"&&r.scope==="项目"));
  await call({op:"chatAccessRevoke",id,projectId,version:g.version});
  await assert.rejects(engine.handle({op:"chatProjectSend",...draft,materials:list.stamp},"desktop"),/失效|授权/);
  await assert.rejects(call({op:"chatSend",id,projectId,choice,input,materials:list.stamp}),/失效|授权|新建/);
  assert.equal(messages.filter(m=>m.method==="turn/start").length,1);
});

test("06b · 同名旧项目分范围展示记忆，纠错和撤销不会重用旧预览或改变其他项目",async t=>{
  const {call,engine,db,provider,queue,seen,end}=fixture(t);
  const choice=await provider();
  const a=await call({op:"chatProject",name:"同名空间",pinned:false});
  const b=randomUUID();
  // 当前 UI 禁止同名，直接放入旧库记录以验证兼容导入或历史改名的实际身份边界。
  db.putChatProject({id:b,name:"同名空间",pinned:false});
  /** 通过真实候选和确认流程分别选取同主题条目。 */
  async function selectMemory(projectId:string,text:string){
    const {scope}=await call({op:"chatProjectDetail",id:projectId});
    const created=await engine.handle({op:"memoryPropose",data:{scope,kind:"事实",topic:"同主题",text,origin:"本机",expires:Date.now()+86400000,hard:false}}) as import("../../packages/protocol/src").MemoryItem;
    await engine.handle({op:"memoryChange",id:created.id,revision:created.revision,action:"确认"});
    const items=(await call({op:"chatMentions",projectId,category:"记忆",query:"同主题"})).items;
    assert.equal(items.length,1);
    const value=await call({op:"chatMentionRead",source:items[0].source,projectId});
    const draft={choice,projectId,input:{text:"核对",files:[value]}};
    const item=db.memories(scope)[0];
    const review=await call({op:"chatMaterials",...draft});
    assert(review.stamp);
    const row=review.rows.find(r=>r.file===0);
    assert.equal(row?.validUntil,item.expires);
    assert.equal(row?.version,"v2");
    assert.match(row?.excerpt??"",new RegExp(text));
    return {draft,review,ref:{id:item.id,revision:item.revision,scope}};
  }
  const left=await selectMemory(a,"甲的依据"),right=await selectMemory(b,"乙的依据");
  await assert.rejects(engine.handle({op:"memoryImpact",...left.ref,scope:right.ref.scope}),/当前范围/);
  const send={op:"chatSend" as const,...left.draft,materials:left.review.stamp};
  queue.push(answer());
  const id=await call(send);
  assert.equal((await end(id)).status,"已完成");
  const impact=await engine.handle({op:"memoryImpact",...left.ref}) as import("../../packages/protocol/src").KnowledgeReplies["memoryImpact"];
  assert.deepEqual(impact.chats.map(r=>[r.thread,r.count,r.current,r.queue]),[[id,1,true,false]]);
  assert(!JSON.stringify(impact).includes("甲的依据"));
  const pending=await call({op:"chatMaterials",...left.draft});
  const next=await engine.handle({op:"memoryCorrect",id:left.ref.id,revision:left.ref.revision,origin:"新版依据",text:"甲的修订",expires:null}) as import("../../packages/protocol/src").MemoryItem;
  await assert.rejects(call({...send,materials:pending.stamp}),/引用|清单/);
  await assert.rejects(engine.handle({op:"memoryImpact",...left.ref}),/版本/);
  const past=await engine.handle({op:"memoryImpact",...left.ref,revision:next.revision}) as typeof impact;
  assert.equal(past.chats[0].current,false);
  queue.push(answer());
  const other=await call({op:"chatSend",...right.draft,materials:right.review.stamp});
  assert.equal((await end(other)).status,"已完成");
  assert.doesNotMatch(JSON.stringify(seen[1].body),/甲的/);
  const last=await call({op:"chatMaterials",...right.draft});
  await engine.handle({op:"memoryChange",id:right.ref.id,revision:right.ref.revision,action:"撤销"});
  await assert.rejects(call({op:"chatSend",...right.draft,materials:last.stamp}),/引用|清单/);
  assert.equal(seen.length,2);
});

test("06b · 待发箱计入受影响引用，停止本轮后引用仍有出处",async t=>{
  const {db,call,engine,state,choice}=await accountBindingFixture(t);
  state.hold=true;
  const item=await engine.handle({op:"memoryPropose",data:{scope:"user",kind:"偏好",topic:"待发箱",text:"需要确认的记忆",origin:"临时",expires:null,hard:false}}) as import("../../packages/protocol/src").MemoryItem;
  await engine.handle({op:"memoryChange",id:item.id,revision:item.revision,action:"确认"});
  const file=await call({op:"chatMentionRead",source:{kind:"记忆",id:item.id}});
  const id=await call({op:"chatSend",choice,input});
  const turnId=db.chatTurns(id)[0].id;
  await call({op:"chatSend",id,choice,input:{text:"使用记忆",files:[file]},queueAfter:turnId});
  const cmd={op:"memoryImpact" as const,id:item.id,scope:"user",revision:item.revision+1};
  const result=await engine.handle(cmd) as import("../../packages/protocol/src").KnowledgeReplies["memoryImpact"];
  assert.deepEqual(result.chats.map(r=>[r.thread,r.queue,r.current]),[[id,true,true]]);
  await call({op:"chatStop",id,turnId});
  const after=await engine.handle(cmd) as typeof result;
  assert.equal(after.chats[0].count,1);
});

test("06b · 超出 HTTP 预算不生成可发送凭据，手动缩减后只发所选材料",async t=>{
  const {call,provider,seen,end,queue}=fixture(t);
  const choice=await provider();
  const files=Array.from({length:9},(_,i)=>({name:i+".txt",type:"text" as const,data:"候选资料第"+i+"份",slot:i+1,chip:true as const}));
  const list=await call({op:"chatMaterials",choice,input:{text:"核对",files}});
  assert.equal(list.stamp,undefined);
  assert.match(list.issues[0],/8 项/);
  assert.equal(list.rows.filter(r=>r.file!==undefined).length,9);
  assert.equal(list.budget.count,9);
  assert(list.budget.textTokens>0&&!list.budget.window);
  const draft={text:"核对",files:files.slice(1)};
  const ready=await call({op:"chatMaterials",choice,input:draft});
  assert(ready.stamp);
  queue.push(answer());
  await end(await call({op:"chatSend",choice,input:draft,materials:ready.stamp}));
  assert.match(JSON.stringify(seen[0].body),/候选资料第8份/);
  assert.doesNotMatch(JSON.stringify(seen[0].body),/候选资料第0份/);
});

test("06c · 交接分段只含本人选项，取消、篡改、超限及凭据重放不发出请求",async t=>{
  const {call,db,provider,engine,seen,queue,end}=fixture(t);
  const choice=await provider();
  queue.push(answer("可携带的公开回答"));
  const id=await call({op:"chatSend",choice,input:{text:"第一轮 /Users/demo/hidden",files:[]}});
  const first=await end(id);
  const next={...choice,model:"model-B"};
  const before=db.chatTurns(id);
  const canceled=await reviewedHandoff(engine,id,next,"待确认");
  assert(!canceled.review.body.includes("/Users"));
  await call({op:"chatHandoffCancel",ticket:canceled.list.ticket});
  await assert.rejects(canceled.send(),/重新核对/);
  assert.deepEqual(db.chatTurns(id),before);
  const flow=await reviewedHandoff(engine,id,next,"下一步",r=>r.kind==="回复");
  const {command}=flow;
  await assert.rejects(call(command),/桌面主窗口/);
  const altered=await reviewedHandoff(engine,id,next,"篡改测试");
  await assert.rejects(engine.handle({...altered.command,text:"替换正文"},"desktop"),/重新核对/);
  await assert.rejects(altered.send(),/重新核对/);
  const reordered=await reviewedHandoff(engine,id,next,"顺序测试");
  await assert.rejects(engine.handle({...reordered.command,picks:[]},"desktop"),/重新核对/);
  await assert.rejects(call({op:"chatSend",id,choice:next,input,confirmHistory:true}),/交接/);
  assert(!request.safeParse({...command,choice}).success);
  await assert.rejects(call({op:"chatHandoffCheck",ticket:command.ticket,picks:command.picks,text:"x".repeat(100000)}),/超出容量/);
  await assert.rejects(flow.send(),/重新核对/);
  assert.equal(seen.length,1);
  const fresh=await reviewedHandoff(engine,id,next,"下一步",r=>r.kind==="回复");
  queue.push(answer("已接续"));
  await fresh.send();
  const second=await end(id);
  assert.equal(second.status,"已完成",second.error);
  assert(second.segment&&second.segment!==first.segment);
  assert.deepEqual(db.chatTurns(id)[0],first);
  assert.deepEqual(seen[1].body.messages instanceof Array&&seen[1].body.messages.slice(1),[{role:"user",content:fresh.review.body}]);
  await assert.rejects(fresh.send(),/重新核对/);
  queue.push(answer("确认"));
  await call({op:"chatSend",id,choice:next,input:{text:"继续",files:[]}});
  await end(id);
  assert.doesNotMatch(JSON.stringify(seen[2].body),/第一轮|hidden/);
  assert.match(JSON.stringify(seen[2].body),/可携带的公开回答/);
  assert.equal(seen.length,3);
});

test("06c · 项目文件、图片、过期记忆和失败轮次不随交接重放，旧历史与凭据各自隔离", async t=>{
  const {call,engine,db,provider,queue,seen,end,create}=projectFixture(t);
  const {projectId,selected}=await create();
  const choice=await provider(),next=await provider({name:"新目标"});
  const memory=await engine.handle({op:"memoryPropose",data:{scope:"user",topic:"阶段联验",text:"不得转交的旧记忆",kind:"事实",origin:"本人",expires:null,hard:false}}) as import("../../packages/protocol/src").MemoryItem;
  await engine.handle({op:"memoryChange",id:memory.id,revision:memory.revision,action:"确认"});
  const file=await call({op:"chatMentionRead",projectId,source:{kind:"记忆",id:memory.id}});
  queue.push(answer("依赖文件的回复"));
  const id=await call({op:"chatSend",choice,projectId,input:{text:"仅传公开问题",files:[
    {name:"示例.ts",folderId:selected[0],slot:1,chip:true,type:"text",data:"本地文件副本"},
    {name:"私有图.png",type:"image/png",data:"iVBORw0KGgo="},file
  ]}});
  assert.equal((await end(id)).status,"已完成");
  await engine.handle({op:"memoryChange",id:memory.id,revision:memory.revision+1,action:"过期"});
  queue.push(new Response("",{status:503}));
  await call({op:"chatSend",id,choice,input:{text:"失败原文",files:[]}});
  assert.equal((await end(id)).status,"失败");
  const before=db.chatTurns(id);
  const transfer=await reviewedHandoff(engine,id,next,"仅文字核对");
  assert.deepEqual(transfer.list.items.map(x=>x.excerpt),["仅传公开问题"]);
  assert.doesNotMatch(JSON.stringify(transfer.list),/iVBOR|不得转交|文件副本|失败原文|依赖文件|示例.ts/);
  queue.push(answer("新段答复"));
  await transfer.send();
  assert.equal((await end(id)).status,"已完成");
  const body=JSON.stringify(seen.at(-1)!.body);
  assert.match(body,/仅传公开问题/);
  assert.doesNotMatch(body,/iVBOR|不得转交|文件副本|失败原文|依赖文件|示例.ts/);
  assert.deepEqual(db.chatTurns(id).slice(0,2),before);
});

test("06c · 原账号重登其他工作区、目标登录漂移、改绑和真实分段续接",async t=>{
  const {a,b,call,choice,db,state,messages,engine,data,providerId,end}=await accountBindingFixture(t);
  const id=await call({op:"chatSend",choice,input});
  const first=await end(id);
  const original=db.nativeBinding(id,first.id);
  const change={op:"chatSaveProvider" as const,data:{...data,id:providerId,codexAuthId:b.id}};
  await call(change);
  const other={...choice,codexAuthId:b.id};
  const transfer=await reviewedHandoff(engine,id,other,"交接",r=>r.kind==="提问");
  state.workspaces.set(a.root,"another-workspace");
  await assert.rejects(transfer.send(),/认证|账号|工作区/);
  state.workspaces.clear();
  await assert.rejects(transfer.send(),/重新核对/);
  const moved=await reviewedHandoff(engine,id,other,"目标登录变化");
  state.workspaces.set(b.root,"another-workspace");
  await assert.rejects(moved.send(),/认证|账号|工作区/);
  state.workspaces.clear();
  const rebound=await reviewedHandoff(engine,id,other,"改绑");
  await call({op:"chatSaveProvider",data:{...data,id:providerId}});
  await assert.rejects(rebound.send(),/重新核对/);
  assert.equal(messages.filter(m=>m.method==="turn/start").length,1);
  assert.equal(db.chatTurns(id).length,1);
  await call(change);
  const current=await reviewedHandoff(engine,id,other,"仅传已选",r=>r.kind==="提问");
  await current.send();
  const second=await end(id);
  assert.equal(second.status,"已完成",second.error);
  const fresh=db.nativeBinding(id,second.id);
  assert(fresh.threadId!==original.threadId);
  assert.equal(messages.filter(m=>m.method==="thread/inject_items").length,0);
  assert.equal((messages.filter(m=>m.method==="turn/start").at(-1)!.params.input as {text:string}[])[0].text,current.review.body);
  await call({op:"chatSend",id,choice:{...other,model:"model-B"},input});
  const third=await end(id);
  assert.equal(third.status,"已完成",third.error);
  assert.equal(db.nativeBinding(id,third.id).threadId,fresh.threadId);
  assert.equal(third.segment,second.segment);
  assert.deepEqual(db.nativeBinding(id,first.id),original);
});

test("06c · 授权项目交接只带提问，撤权使预览失效，确认成功才释放原授权",{skip:process.platform!=="darwin"},async t=>{
  const {choice,call,authorize,send,end,provider,queue,seen,db,engine,projectId,first}=await readFixture(t);
  const dest=await provider({name:"新网关"});
  for(const withdraw of [true,false]){
    const g=await authorize();
    const id=await send(g,"请核对检查目标");
    const prior=await end(id);
    assert.equal(prior.status,"已完成",prior.error);
    const flow=await reviewedHandoff(engine,id,dest,"交接",()=>true,g.version);
    assert.deepEqual(flow.list.items.map(i=>i.kind),["提问"]);
    assert.equal(db.chatThread(id).segment,g.segment);
    if(withdraw){
      await call({op:"chatAccessRevoke",id,projectId,version:g.version});
      await assert.rejects(flow.send(),/授权|变化/);
      assert.equal(seen.length,0);
    }else{
      queue.push(answer());
      await flow.send();
      assert.equal((await end(id)).status,"已完成");
      assert.equal((await call({op:"chatList"})).readAccess,undefined);
      assert(!db.chatThread(id).snapshot&&db.chatThread(id).plainChat);
      assert(!JSON.stringify(seen[0].body).includes(first));
      assert(!JSON.stringify(seen[0].body).includes(choice.codexAuthId!));
    }
  }
});

test("06c · 已脱离机器人的私聊标记在改名后仍排除整段",async t=>{
  const {call,engine,db,provider,end,queue}=fixture(t);
  const choice=await provider();
  queue.push(answer("私聊回答"));
  const id=await call({op:"chatSend",choice,input});
  const old=await end(id);
  db.putChatTurn(id,{...old,privateChannel:true});
  db.putChatThread({...db.chatThread(id),title:"重新命名"});
  const flow=await reviewedHandoff(engine,id,{...choice,model:"model-B"},"新提问");
  assert.equal(flow.list.items.length,0);
  assert.equal(flow.review.body,"新提问");
});

test("06a 06c 模型代理 · 切换实际线路使两种旧确认失效，单模型直连不受影响", async (t) => {
  const { call, engine, seen, provider, queue, end, db } = fixture(t);
  const choice = await provider({ modelOptions: [{ id: "model-B", useProxy: false }] });
  const direct = { ...choice, model: "model-B" };
  queue.push(answer("原始回答"));
  const id = await call({ op: "chatSend", choice: direct, input });
  await end(id);
  const preview = await call({ op: "chatMaterials", choice, input });
  const retained = await call({ op: "chatMaterials", choice: direct, input });
  const transfer = await reviewedHandoff(engine, id, choice, "交接本轮");
  await call({ op: "chatProxy", address: "127.0.0.1:17891" });
  await assert.rejects(call({ op: "chatSend", choice, input, materials: preview.stamp }), /清单已变化/);
  await assert.rejects(transfer.send(), /重新核对/);
  assert.equal(db.chatTurns(id).length, 1);
  assert.equal(seen.length, 1);
  queue.push(answer("直连回答"));
  const same = await call({ op: "chatSend", choice: direct, input, materials: retained.stamp });
  assert.equal((await end(same)).reply, "直连回答");
  assert.equal(seen.length, 2);
});

test("09i 模型代理 · 引擎接受发送后等待凭据期间切换，原请求只走旧代理", async (t) => {
  // 引擎构造时复制宿主，必须提前注入暂停点，并证明解密确实在等待。
  let release!: () => void;
  let unlocks = 0;
  const delay = new Promise<void>((resolve) => { release = resolve; });
  const { call, provider, end } = fixture(t, ":memory:", undefined, () => {
    unlocks++;
    return delay;
  });
  t.mock.restoreAll();
  assert.equal(globalThis.fetch, originalFetch, "回环请求仍由前一用例拦截");
  const hits: string[] = [];
  /** 两个代理和目标都只计本机到达次数，不转发、不保留头或正文。 */
  async function local(name: string) {
    const server = createServer((req, res) => {
      hits.push(name);
      req.resume();
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: name }, finish_reason: "stop" }] }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.closeAllConnections(); server.close(); });
    const address = server.address();
    assert(address && typeof address !== "string");
    return "http://127.0.0.1:" + address.port;
  }
  const target = await local("直连"), first = await local("原代理"), next = await local("新代理");
  const choice = await provider({ host: target, token: randomUUID() });
  await call({ op: "chatProxy", address: first });
  const list = await call({ op: "chatMaterials", choice, input });
  assert(list.stamp);
  const id = await call({ op: "chatSend", choice, input, materials: list.stamp });
  assert.equal(unlocks, 1);
  await call({ op: "chatProxy", address: next });
  assert.deepEqual(hits, []);
  release();
  const firstResult = await end(id);
  assert.equal(firstResult.reply, "原代理", firstResult.error);
  assert.equal((await end(await call({ op: "chatSend", choice, input }))).reply, "新代理");
  assert.deepEqual(hits, ["原代理", "新代理"]);
});

test("对话过程 · Responses 定稿修订、缺帧、错轮与截断不会重复或误报完成", async (t) => {
  const { provider, call, queue, end, seen, db } = fixture(t);
  const choice = await provider({ protocol: "responses" });
  const part = {
    type: "response.output_text.delta",
    sequence_number: 1,
    delta: "甲乙",
    item_id: "m",
    response_id: "r",
  };
  for (const [tail, expected, status] of [
    [["甲乙丙"], "甲乙丙", "已完成"],
    [["甲乙"], "甲乙", "已完成"],
    [["短"], "短", "已完成"],
    [["修正", "稿"], "修正稿", "已完成"],
    [[], "甲乙", "失败"],
    [["错轮"], "甲乙", "失败"],
    [["错项"], "甲乙", "失败"],
    [["部分"], "部分", "失败"],
  ] as const) {
    const truncated = expected === "部分";
    queue.push(
      stream(part, {
        type: truncated ? "response.incomplete" : "response.completed",
        sequence_number: 3,
        response: {
          id: tail[0] === "错轮" ? "other" : "r",
          status: truncated ? "incomplete" : "completed",
          incomplete_details: truncated ? { reason: "max_output_tokens" } : undefined,
          output: [
            { type: "reasoning", content: "不可见" },
            { type: "message", role: "user", content: "提问" },
            ...tail.map((text, i) => ({
              type: "message",
              id: text === "错项" ? "x" : i ? "n" : "m",
              content: [{ type: "output_text", text }],
            })),
          ],
        },
      }),
    );
    const id = await call({ op: "chatSend", choice, input });
    const last = await end(id);
    assert.equal(last.reply, expected);
    assert.equal(last.status, status);
    assert.equal(!!last.truncated, truncated);
    assert.equal(db.chatTurns(id).at(-1)?.reply, expected);
  }
  assert.equal(seen.length, 8);
});

test("06c · 成功和失败工具滚出过程窗口后，重启及分支仍排除依赖回复", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hub-handoff-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "hub.sqlite");
  const { call, db, provider, queue, end, engine } = fixture(t, file);
  const choice = await provider(),
    next = { ...choice, model: "model-B" };
  const threads: string[] = [];
  for (const exitCode of [0, 1]) {
    queue.push(answer("依赖工具的回复"));
    const id = await call({ op: "chatSend", choice, input: { text: "公开提问", files: [] } });
    const turn = await end(id);
    const u = new ChatUpdates(turn, () => {});
    u.operation("command", "tool", false, { exitCode });
    // 失败操作晚于普通说明淘汰。先用并行操作挤出失败行，再结束并滚出其余操作。
    if (exitCode) {
      for (let i = 0; i < 120; i++) u.operation("command", "parallel" + i, true, {});
      for (let i = 0; i < 120; i++) u.operation("command", "parallel" + i, false, {});
    }
    for (let i = 0; i < 120; i++) u.step("message:" + i, "公开说明" + i);
    assert.equal(turn.operations, undefined);
    assert.equal(turn.omittedActivity?.[exitCode ? "failed" : "done"], 1);
    db.putChatTurn(id, turn);
    threads.push(id, await call({ op: "chatFork", id, turnId: turn.id, before: false }));
  }
  engine.close();
  const second = fixture(t, file);
  for (const id of threads) {
    const { list } = await reviewedHandoff(second.engine, id, next, "继续");
    assert.deepEqual(
      list.items.map((i) => i.kind),
      ["提问"],
    );
  }
  assert.equal(second.seen.length, 0);
});

test("请求台账 · HTTP 累计更正覆盖旧分项，缺项保留，退序帧不能覆盖新值", async (t) => {
  const { call, provider, queue, end } = fixture(t);
  for (const protocol of ["chat", "responses"] as const) {
    const choice = await provider({ name: protocol, protocol });
    queue.push(
      protocol === "chat"
        ? stream(
            {
              choices: [{ delta: { content: "核对" } }],
              usage: { prompt_tokens: 50, completion_tokens: 50 },
            },
            {
              choices: [{ delta: { content: "更新" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 40, completion_tokens: 110 },
            },
          )
        : stream(
            {
              type: "response.output_text.delta",
              sequence_number: 1,
              delta: "答",
              usage: { input_tokens: 50, output_tokens: 50 },
            },
            {
              type: "response.output_text.delta",
              sequence_number: 2,
              delta: "复",
              usage: { input_tokens: 40 },
            },
            {
              type: "response.output_text.delta",
              sequence_number: 1,
              delta: "旧",
              usage: { input_tokens: 100 },
            },
            {
              type: "response.completed",
              sequence_number: 3,
              response: { usage: { output_tokens: 110 } },
            },
          ),
    );
    const id = await call({ op: "chatSend", choice, input });
    const last = await end(id);
    const usage = await call({ op: "chatUsage", range: { thread: id, turn: last.id } });
    assert.equal(last.status, "已完成");
    assert.deepEqual(
      [last.stats?.inputTokens, last.stats?.outputTokens, last.stats?.contextTokens],
      [40, 110, 150],
    );
    assert.equal(usage.count, 1);
    assert.deepEqual([usage.rows[0].input, usage.rows[0].output, usage.total], [40, 110, 150]);
  }
});

test("对话派发 · 取回中首轮完成不能继续派发，确认前编辑使旧移除失效", async t=>{
  const {call,provider,queue,end,seen}=fixture(t);
  const choice=await provider();
  let controller!:ReadableStreamDefaultController;
  queue.push(new Response(new ReadableStream({start(c){controller=c;}})));
  const id=await call({op:"chatSend",choice,input});
  const queueAfter=(await call({op:"chatRead",id})).turns[0].id;
  await call({op:"chatSend",choice,id,queueAfter,input:{text:"待取回",files:[]}});
  const initial=(await call({op:"chatRead",id})).queue!;
  assert.ok(!initial.paused);
  const item=initial.items[0].id;
  const claim=await call({op:"chatQueueTake",id,item,version:initial.version});
  assert.equal(claim.input.text,"待取回");
  const edit=await call({op:"chatQueue",id,item,version:claim.queueVersion,action:"edit",text:"更新后"});
  assert.ok(edit.version>claim.queueVersion);
  await assert.rejects(call({op:"chatQueue",id,item,version:claim.queueVersion,action:"remove"}),/已变化/);
  controller.enqueue(Buffer.from('data: {"choices":[{"delta":{"content":"完成"},"finish_reason":"stop"}]}\n\n'));
  controller.close();
  assert.equal((await end(id)).status,"已完成");
  const after=(await call({op:"chatRead",id})).queue!;
  assert.ok(after.paused);
  assert.deepEqual(after.items.map(i=>i.text),["更新后"]);
  assert.equal(seen.length,1);
});
