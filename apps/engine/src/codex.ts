import childProcess from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { z } from "zod";
import { version } from "../../../package.json";
import {
  Problem,
  effortId,
  modelId,
  type ChatChoice,
  type ChatTurn,
  type CodexModel,
  type PromptInput,
} from "../../../packages/protocol/src";

// Finder 启动时不依赖终端 PATH。优先使用桌面应用自带的版本，绝不接收渲染层提供的程序或参数。
const home = homedir();
const programs =
  process.platform === "win32"
    ? [join(home, ".local", "bin", "codex.exe")]
    : [
        ...(process.platform === "darwin"
          ? ["/Applications", join(home, "Applications")].flatMap((dir) => [
              join(
                dir,
                "ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
              ),
              join(dir, "Codex.app/Contents/Resources/codex"),
            ])
          : []),
        join(home, ".local/bin/codex"),
        "/opt/homebrew/bin/codex",
        "/usr/local/bin/codex",
        "/usr/bin/codex",
      ];
const incompatible =
  "本机 Codex 未确认无工具会话，请更新 ChatGPT 或 Codex 后重试";
const disconnected = "无法连接本机 Codex，请检查安装、登录和网络";
const login = "请先在本机 Codex 中使用 ChatGPT 登录";
const failed = "Codex 未完成回复，请检查模型权限、额度和网络";
// 只提取协议所需的字段，不将用户身份、诊断、推理或工具内容交给窗口。
const frame = z.object({
  id: z.union([z.string(), z.number()]).nullish(),
  method: z.string().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});
const page = z.object({
  data: z.array(
    z.object({
      model: modelId,
      hidden: z.boolean(),
      isDefault: z.boolean(),
      supportedReasoningEfforts: z
        .array(z.object({ reasoningEffort: effortId }))
        .default([]),
      defaultReasoningEffort: effortId.nullish(),
    }),
  ),
  nextCursor: z.string().nullish(),
});
const started = z.object({
  isolatedDynamicTools: z.literal(true),
  thread: z.object({
    id: z.string().min(1),
    ephemeral: z.literal(true),
    environments: z.array(z.unknown()).length(0),
  }),
  modelProvider: z.literal("openai"),
  model: modelId,
  sandbox: z.object({ type: z.literal("readOnly") }),
  approvalPolicy: z.literal("never"),
  instructionSources: z.array(z.unknown()).length(0),
});

/** stdio 每行一个 JSON 对象。解码器拼接多字节字符，总量限制与已有模型响应一致。 */
async function* frames(stream: Readable) {
  let line = "",
    size = 0;
  for await (const chunk of stream.setEncoding("utf8")) {
    size += Buffer.byteLength(chunk);
    if (size > 16 * 1024 * 1024)
      throw new Problem("Codex 响应过大，请缩短对话");
    line += chunk;
    let end;
    while ((end = line.indexOf("\n")) >= 0) {
      const raw = line.slice(0, end);
      line = line.slice(end + 1);
      if (raw.trim()) yield frame.parse(JSON.parse(raw));
    }
  }
  throw new Problem("本机 Codex 连接已中断，请检查版本和登录状态");
}

/** 每次检查或生成独占一个 stdio 会话，不监听端口，不读取或复制 Codex 凭据。 */
async function withCodex<T>(
  signal: AbortSignal,
  work: (client: Client) => Promise<T>,
) {
  signal.throwIfAborted();
  const file = programs.find((path) => fs.existsSync(path));
  if (!file) throw new Problem("未找到本机 Codex，请安装或更新 ChatGPT 桌面版");
  const child = childProcess.spawn(
    file,
    [
      "app-server",
      "--listen",
      "stdio://",
      "-c",
      'model_provider="openai"',
      "-c",
      "features.hooks=false",
      "-c",
      "features.plugins=false",
    ],
    {
      cwd: tmpdir(),
      windowsHide: true,
      shell: false,
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  // 子进程提前关闭时 stdin 可能先报 EPIPE，统一由下方读取流程给出脱敏错误。
  child.stdin.on("error", () => {});
  const stream = frames(child.stdout);
  /** 取消时终止本次专用进程，不影响本机其他 Codex 窗口或会话。 */
  function cancel() {
    child.kill("SIGKILL");
  }
  signal.addEventListener("abort", cancel, { once: true });
  let sequence = 0;
  /** 不接受服务端的工具、授权、密钥或交互请求。 */
  async function next() {
    const event = await stream.next();
    signal.throwIfAborted();
    if (event.done) throw new Problem(disconnected);
    if (event.value.method && event.value.id != null)
      throw new Problem(incompatible);
    return event.value;
  }
  /** 每个进程只有一个在途请求，跳过与它无关的状态通知。 */
  async function call(method: string, params: object) {
    signal.throwIfAborted();
    const id = ++sequence;
    child.stdin.write(JSON.stringify({ method, id, params }) + "\n");
    for (;;) {
      const msg = await next();
      if (msg.id !== id) continue;
      if (msg.error || !msg.result)
        throw new Problem(
          method === "thread/start"
            ? incompatible
            : method === "turn/start"
              ? failed
              : method === "thread/inject_items"
                ? "无法传入历史消息，请更新 Codex 或新建对话"
                : disconnected,
        );
      return msg.result;
    }
  }
  try {
    await once(child, "spawn");
    await call("initialize", {
      clientInfo: { name: "async_hub", title: "Async Hub", version },
      capabilities: { experimentalApi: true },
    });
    child.stdin.write('{"method":"initialized","params":{}}\n');
    const account = await call("account/read", { refreshToken: false });
    if (
      !z
        .object({ account: z.object({ type: z.literal("chatgpt") }) })
        .safeParse(account).success
    )
      throw new Problem(login);
    return await work({ call, next });
  } catch (error) {
    if (error instanceof Problem) throw error;
    throw new Problem(disconnected);
  } finally {
    signal.removeEventListener("abort", cancel);
    child.stdin.end();
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      // 正常完成先通过 EOF 通知退出，异常的 CLI 不应留在后台。
      const timeout = setTimeout(() => child.kill("SIGKILL"), 1500);
      timeout.unref();
      child.once("close", () => clearTimeout(timeout));
    }
  }
}
type Client = {
  call: (method: string, params: object) => Promise<unknown>;
  next: () => Promise<z.infer<typeof frame>>;
};

/** 旧版本可能忽略实验参数，必须在交付任何用户内容前确认实际隔离状态和选定模型。 */
async function start(client: Client, model: string, instructions: string) {
  const result = started.safeParse(
    await client.call("thread/start", {
      modelProvider: "openai",
      model,
      allowProviderModelFallback: false,
      ephemeral: true,
      isolatedDynamicTools: true,
      dynamicTools: [],
      environments: [],
      sandbox: "read-only",
      approvalPolicy: "never",
      baseInstructions: "你是 Async Hub 的对话助手。",
      developerInstructions: instructions,
    }),
  );
  if (!result.success) throw new Problem(incompatible);
  if (result.data.model !== model)
    throw new Problem("Codex 未使用所选模型，请重新获取模型");
  return result.data.thread.id;
}

/** 设置、对话和发送校验共用同一份目录解析规则，保留每个模型自己的档位顺序。 */
async function readCatalog(client: Client) {
  const models = new Map<string, CodexModel>(),
    cursors = new Set<string>();
  let cursor: string | undefined, preferred: string | undefined;
  do {
    const list = page.parse(
      await client.call("model/list", {
        modelProvider: "openai",
        limit: 100,
        includeHidden: false,
        cursor,
      }),
    );
    for (const m of list.data) {
      if (m.hidden) continue;
      const efforts = [
        ...new Set(m.supportedReasoningEfforts.map((e) => e.reasoningEffort)),
      ];
      const recommended = m.defaultReasoningEffort;
      models.set(m.model, {
        model: m.model,
        efforts,
        defaultEffort:
          recommended && efforts.includes(recommended)
            ? recommended
            : undefined,
      });
      if (m.isDefault) preferred = m.model;
    }
    cursor = list.nextCursor ?? undefined;
    if (cursor && cursors.has(cursor))
      throw new Problem("Codex 模型目录分页异常");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  const first = preferred ?? models.keys().next().value;
  if (!first) throw new Problem("本机 Codex 没有返回可用的模型");
  return { models, first };
}

/** 对话页只读可见模型的推理档位，不创建线程，也不附带对话内容。 */
export function codexEfforts(signal: AbortSignal) {
  return withCodex(signal, async (client) => {
    const { models } = await readCatalog(client);
    return [...models.values()];
  });
}

/** 设置页的连接检查还需确认当前版本能创建隔离线程，推荐模型排在首位。 */
export function codexModels(signal: AbortSignal) {
  return withCodex(signal, async (client) => {
    const { models, first } = await readCatalog(client);
    await start(client, first, "仅使用对话内容回答问题。");
    models.delete(first);
    return [first, ...models.keys()];
  });
}

/** 只接收内嵌图片和显式提供的文本，禁止传递本机文件路径。 */
function parts(input: PromptInput) {
  const data: (
    | { type: "text"; text: string; text_elements: never[] }
    | { type: "image"; url: string }
  )[] = [];
  if (input.text)
    data.push({ type: "text", text: input.text, text_elements: [] });
  for (const file of input.files) {
    if (file.type === "text")
      data.push({
        type: "text",
        text: "附件「" + file.name + "」\n" + file.data,
        text_elements: [],
      });
    else
      data.push({
        type: "image",
        url: "data:" + file.type + ";base64," + file.data,
      });
  }
  return data;
}

/** 按 Hub 的完成轮次恢复角色与附件，不复用或查找用户原有的 Codex 线程。 */
function context(history: ChatTurn[]) {
  return history
    .filter((t) => t.status === "已完成")
    .flatMap((t) => [
      {
        type: "message",
        role: "user",
        content: parts(t.input).map((p) =>
          p.type === "text"
            ? { type: "input_text", text: p.text }
            : { type: "input_image", image_url: p.url },
        ),
      },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: t.reply }],
      },
    ]);
}

/** 每轮只接收本次线程和轮次的可见回答，结束事件和非空文本缺一不可。 */
export function generateWithCodex(
  choice: ChatChoice,
  history: ChatTurn[],
  input: PromptInput,
  instructions: string,
  signal: AbortSignal,
  append: (text: string) => void,
) {
  return withCodex(signal, async (client) => {
    // 账号或 CLI 可能已更换，不能把旧选择、伪造档位或其他模型的档位交给本轮。
    if (choice.effort !== "auto") {
      const { models } = await readCatalog(client);
      if (!models.get(choice.model)?.efforts.includes(choice.effort))
        throw new Problem(
          "本机 Codex 不支持该模型的所选推理强度，请重新进入对话并选择",
        );
    }
    const threadId = await start(client, choice.model, instructions);
    const items = context(history);
    if (items.length)
      await client.call("thread/inject_items", { threadId, items });
    const { turn } = z
      .object({ turn: z.object({ id: z.string().min(1) }) })
      .parse(
        await client.call("turn/start", {
          threadId,
          input: parts(input),
          effort: choice.effort === "auto" ? undefined : choice.effort,
        }),
      );
    let streaming = false,
      received = false;
    const sent = new Map<string, string>();
    for (;;) {
      const { method, params: p } = await client.next();
      if (!p || p.threadId !== threadId) continue;
      if (method === "turn/completed") {
        const result = z
          .object({
            id: z.string(),
            status: z.string(),
            error: z.unknown().nullish(),
          })
          .parse(p.turn);
        if (result.id !== turn.id) continue;
        if (result.status !== "completed" || result.error || !received)
          throw new Problem(failed);
        return { streaming };
      }
      if (p.turnId !== turn.id) continue;
      if (method === "error" && !p.willRetry) throw new Problem(failed);
      if (
        method === "item/agentMessage/delta" &&
        typeof p.delta === "string" &&
        typeof p.itemId === "string"
      ) {
        append(p.delta);
        streaming = true;
        sent.set(p.itemId, (sent.get(p.itemId) ?? "") + p.delta);
        received ||= !!p.delta.trim();
      } else if (method === "item/completed") {
        const item = z
          .object({
            type: z.literal("agentMessage"),
            id: z.string(),
            text: z.string(),
          })
          .safeParse(p.item);
        if (!item.success) continue;
        const { id, text } = item.data;
        const previous = sent.get(id) ?? "";
        if (!text.startsWith(previous)) throw new Problem(failed);
        if (text.length > previous.length) append(text.slice(previous.length));
        sent.set(id, text);
        received ||= !!text.trim();
      }
    }
  });
}
