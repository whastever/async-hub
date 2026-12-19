import { z } from "zod";

const id = z.uuid();
const name = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\x00-\x1f\x7f]+$/);
export const modelId = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[^\s\x00-\x1f\x7f]+$/);
export const chatProtocols = {
  chat: "OpenAI · Chat Completions",
  responses: "OpenAI · Responses",
  messages: "Anthropic · Messages",
};
const protocol = z.enum(["chat", "responses", "messages"]);
// 本机连接仅用于标识会话接收方，不能被解析为 HTTP 地址或可执行文件路径。
export const codexHost = "codex://local";
const auth = z.enum(["bearer", "x-api-key", "none"]);
// 目录只能追加在已确认的 API 根地址下，拒绝绝对地址、转义和上级路径。
export const catalogPath = z
  .string()
  .trim()
  .max(256)
  .regex(/^\/(?:[\w~-][\w.~-]*\/)*[\w~-][\w.~-]*\/?$/);
const price = z.number().finite().nonnegative();
const modelOption = z.strictObject({
  id: modelId,
  name: name.optional(),
  disabled: z.boolean().optional(),
  protocol: protocol.optional(),
  auth: auth.optional(),
  inputPrice: price.optional(),
  outputPrice: price.optional(),
});
export type ModelOption = z.infer<typeof modelOption>;
export type ModelPrice = Required<
  Pick<ModelOption, "id" | "inputPrice" | "outputPrice">
>;
/** 模型网关和价格源允许任意 HTTP(S) 站点，独立于内置连接器的内网限制。 */
export const modelHost = z
  .string()
  .trim()
  .max(512)
  .transform((raw, ctx) => {
    try {
      if (!/^https?:\/\/[^/]/i.test(raw) || /[?#\\\s\x00-\x1f\x7f]/.test(raw))
        throw Error();
      const u = new URL(raw);
      if (u.username || u.password) throw Error();
      // 保持原有本机地址的规范形式，避免旧密钥绑定和历史会话失效。
      if (u.hostname === "localhost" && u.protocol === "http:")
        u.hostname = "127.0.0.1";
      return u.origin + u.pathname.replace(/\/+$/, "");
    } catch {
      ctx.addIssue({
        code: "custom",
        message: "请填写 HTTP 或 HTTPS 地址，不含账号、参数和锚点",
      });
      return z.NEVER;
    }
  });
const destination = {
  host: z.union([z.literal(codexHost), modelHost]),
  protocol: z.enum([...protocol.options, "codex"]),
};
/** 本地入口与普通供应商双向隔离，禁止把外部地址交给 Codex 或向网关转交本机身份。 */
function validDestination(data: { host: string; protocol: string }) {
  return (data.protocol === "codex") === (data.host === codexHost);
}
/** 在确认框和配置页明确标出云端接收方，避免将本机调用误认为离线推理。 */
export function modelDestination(host: string) {
  return host === codexHost ? "本地 Codex · ChatGPT" : host;
}
const access = z
  .strictObject({
    id: id.optional(),
    ...destination,
    catalogPath: catalogPath.optional(),
    // 省略保留同一端点的旧凭据，空串明确清除凭据。
    token: z
      .string()
      .trim()
      .regex(/^[!-~]{0,4096}$/)
      .optional(),
  })
  .refine(validDestination)
  .refine(
    (a) =>
      a.protocol !== "codex" ||
      (a.token === undefined && a.catalogPath === undefined),
  );
export const providerInput = access
  .safeExtend({
    name,
    enabled: z.boolean(),
    allowProjects: z.boolean().optional(),
    icon: z
      .string()
      .max(32768)
      .regex(/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/)
      .optional(),
    pricingUrl: modelHost.optional(),
    // 保留原模型编号列表和顺序，旧供应商没有覆盖项时继续使用原协议及默认认证。
    modelOptions: z.array(modelOption).max(500).optional(),
    models: z
      .array(modelId)
      .min(1)
      .max(500)
      .refine((ids) => new Set(ids).size === ids.length),
  })
  .refine(({ protocol, pricingUrl, models, modelOptions = [] }) => {
    if (
      protocol === "codex" &&
      (pricingUrl ||
        modelOptions.some(
          (o) =>
            o.protocol ||
            o.auth ||
            o.inputPrice !== undefined ||
            o.outputPrice !== undefined,
        ))
    )
      return false;
    const ids = new Set(models);
    return modelOptions.every((o) => ids.delete(o.id));
  });
export type ModelAccess = z.infer<typeof access>;
export type ProviderInput = z.infer<typeof providerInput>;
export type ModelProvider = Omit<ProviderInput, "id" | "token"> & {
  id: string;
  hasKey: boolean;
  preferred?: string;
};
/** 列表、默认模型和引擎共用启停规则。供应商开关不改变逐模型的选择。 */
export function enabledModels(
  provider: Pick<ProviderInput, "models" | "modelOptions">,
) {
  const disabled = new Set(
    provider.modelOptions?.filter((o) => o.disabled).map((o) => o.id),
  );
  return provider.models.filter((id) => !disabled.has(id));
}
/** 协议和认证按模型解析。默认认证随最终协议调整，模型不能指定新的请求地址。 */
export function modelRoute(
  provider: Pick<ProviderInput, "protocol" | "modelOptions">,
  id: string,
) {
  const option = provider.modelOptions?.find((o) => o.id === id);
  if (provider.protocol === "codex")
    return {
      protocol: "codex" as const,
      auth: "none" as const,
      name: option?.name ?? id,
    };
  const protocol = option?.protocol ?? provider.protocol;
  const auth =
    option?.auth ?? (protocol === "messages" ? "x-api-key" : "bearer");
  return { protocol, auth, name: option?.name ?? id };
}
// HTTP 兼容接口保留原有范围。本机 Codex 的可用值由当前模型目录决定。
export const httpEfforts = {
  auto: "自动",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
};
// 目录和提交共用标识格式，允许 CLI 增加新档位，发送前再按模型验证归属。
export const effortId = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._-]*$/i);
export type CodexModel = {
  model: string;
  efforts: string[];
  defaultEffort?: string;
};
export const chatChoice = z
  .strictObject({
    providerId: id,
    model: modelId,
    mode: z.enum(["chat", "plan"]),
    effort: effortId,
    // 发送时核对用户看到的实际目标，防止旧选择静默改投新地址。
    ...destination,
  })
  .refine(validDestination)
  .refine(
    (c) => c.protocol === "codex" || Object.hasOwn(httpEfforts, c.effort),
  );
export type ChatChoice = z.infer<typeof chatChoice>;
/** 同名模型可能位于不同账号或网关。接收方变化时须再次确认携带上下文。 */
export function sameDestination(a: ChatChoice, b: ChatChoice) {
  return (
    a.providerId === b.providerId &&
    a.host === b.host &&
    a.protocol === b.protocol
  );
}
// 限制单轮的 IPC 与落库体积。附件只接受显式上传的文本或常见位图，不接受路径。
export const attachmentLimit = 5 * 1024 * 1024;
const file = z
  .strictObject({
    name: z
      .string()
      .min(1)
      .max(255)
      .regex(/^[^/\\\x00-\x1f]+$/),
    type: z.enum([
      "text",
      "image/jpeg",
      "image/png",
      "image/webp",
      "image/gif",
    ]),
    data: z.string().min(1).max(attachmentLimit),
  })
  .refine((f) =>
    f.type === "text"
      ? !f.data.includes("\0")
      : /^[A-Za-z0-9+/]+={0,2}$/.test(f.data),
  );
export type ChatFile = z.infer<typeof file>;
export const promptInput = z
  .strictObject({
    // 保留粘贴代码的首行缩进，空白判断不改动原始输入。
    text: z.string().max(100000),
    files: z.array(file).max(8),
  })
  .refine(
    (v) =>
      !!(v.text.trim() || v.files.length) &&
      v.files.reduce((n, f) => n + f.data.length, 0) <= attachmentLimit,
  );
export type PromptInput = z.infer<typeof promptInput>;
export type ChatProject = { id: string; name: string; pinned: boolean };
export type ChatThread = {
  id: string;
  title: string;
  projectId?: string | null;
  pinned: boolean;
  archived: boolean;
  updated: number;
  parentId?: string;
  choice: ChatChoice;
};
export type ChatTurn = {
  id: string;
  time: number;
  input: PromptInput;
  choice: ChatChoice;
  providerName: string;
  reply: string;
  status: "生成中" | "已完成" | "已停止" | "失败";
  error?: string;
};
export const chatRequests = [
  z.strictObject({ op: z.literal("chatProviders") }),
  z.strictObject({ op: z.literal("chatModels"), data: access }),
  z.strictObject({ op: z.literal("chatCodexEfforts"), id }),
  z
    .strictObject({
      op: z.literal("chatTest"),
      data: access,
      model: modelId,
      modelProtocol: protocol.optional(),
      auth: auth.optional(),
    })
    .refine(
      (m) => m.data.protocol !== "codex" || (!m.modelProtocol && !m.auth),
    ),
  z.strictObject({ op: z.literal("chatPrices"), url: modelHost }),
  z.strictObject({ op: z.literal("chatSaveProvider"), data: providerInput }),
  z.strictObject({ op: z.literal("chatRemoveProvider"), id }),
  z.strictObject({ op: z.literal("chatDefault"), id, model: modelId }),
  z.strictObject({ op: z.literal("chatList") }),
  z.strictObject({
    op: z.literal("chatSearch"),
    query: z.string().trim().min(1).max(200),
  }),
  z.strictObject({ op: z.literal("chatRead"), id }),
  z.strictObject({ op: z.literal("chatProgress"), id }),
  z.strictObject({
    op: z.literal("chatProject"),
    id: id.optional(),
    name,
    pinned: z.boolean(),
  }),
  z.strictObject({ op: z.literal("chatRemoveProject"), id }),
  z.strictObject({ op: z.literal("chatArchiveProject"), id }),
  z.strictObject({
    op: z.literal("chatUpdate"),
    id,
    data: z.strictObject({
      title: name.optional(),
      pinned: z.boolean().optional(),
      archived: z.boolean().optional(),
      projectId: id.nullable().optional(),
    }),
  }),
  z.strictObject({ op: z.literal("chatDelete"), id }),
  z.strictObject({
    op: z.literal("chatFork"),
    id,
    turnId: id,
    before: z.boolean(),
  }),
  z.strictObject({
    op: z.literal("chatSend"),
    id: id.optional(),
    projectId: id.optional(),
    choice: chatChoice,
    input: promptInput,
    retry: id.optional(),
    confirmHistory: z.boolean().optional(),
  }),
  z.strictObject({ op: z.literal("chatStop"), id, turnId: id }),
] as const;
export type ChatRequest = z.infer<(typeof chatRequests)[number]>;
export type ChatReplies = {
  chatProviders: ModelProvider[];
  chatModels: string[];
  chatCodexEfforts: CodexModel[];
  chatTest: { streaming: boolean };
  chatPrices: ModelPrice[];
  chatList: {
    threads: ChatThread[];
    projects: ChatProject[];
    running: string[];
  };
  chatSearch: string[];
  chatRead: { thread: ChatThread; turns: ChatTurn[] };
  chatProgress: { id: string; reply: string } | null;
  chatSend: string;
  chatFork: string;
  chatProject: string;
  chatSaveProvider: string;
};
