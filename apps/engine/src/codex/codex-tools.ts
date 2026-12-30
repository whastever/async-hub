import { toolBitmaps } from "../chat/chat-images";
import { z } from "zod";
import {
  Problem,
  redact,
  type CodexTool,
  type CodexToolRef,
  type Prefs,
} from "@orbit/protocol";
import { directoryKey } from "./codex-directory";
import {
  argumentSnapshot,
  toolDigest,
  toolProof,
} from "../extensions/tool-identity";
import type { Client } from "./codex";

/** 只有明确收到工具的失败回执才允许模型在原轮继续说明。断线和权限变化仍须中止。 */
export class ToolReportedFailure extends Problem {}

export type ToolAccess = {
  recipient?: string;
  // 独立观察工具事件，不依赖进度面板是否支持该工具。
  observedTool?: () => void;
  generation?: import("@orbit/protocol").GenerationSettings;
  native?: import("./native-approvals").ApprovalHost;
  project?: import("../development/project-snapshot").ProjectSnapshot;
  prefs: () => Prefs;
  /** 受控评审不能将匿名会话当作可稳定识别的账号。 */
  requireIdentity?: boolean;
  /** 受控任务在最后一次异步发现之后仍须持有本次授权。 */
  recheck?: () => void;
  /** 仅桌面对话接收已批准工具的图片，传给模型的文本保持不变。 */
  preview?: (urls: string[]) => void;
  approve?: (
    tool: CodexTool,
    args: string,
    signal: AbortSignal,
  ) => Promise<boolean>;
};
type Source = {
  id: string;
  server: string;
  connector?: string;
  label: string;
  disabled: string[];
  identity: string;
  config: Record<string, unknown>;
};
const object = z.record(z.string(), z.unknown());
const inventory = z.object({
  data: z.array(
    z.object({
      name: z.string(),
      environmentId: z.string().nullish(),
      toolsError: z.string().nullish(),
      tools: z.record(
        z.string(),
        z.looseObject({
          name: z.string(),
          description: z.string().nullish(),
          inputSchema: object,
          annotations: object.nullish(),
          _meta: object.nullish(),
        }),
      ),
    }),
  ),
  nextCursor: z.string().nullish(),
});

/** 根据当前偏好重新授权。只读必须由工具明确标注，缺失或矛盾的标注一律按可能写入处理。 */
export function authorize(
  access: ToolAccess,
  source: string,
  tool?: CodexTool,
) {
  const prefs = access.prefs();
  if (prefs.appliedPreferences?.plugins === false)
    throw new Problem("插件已停用");
  if (prefs.codexItems?.[source] !== "on")
    throw new Problem("请先在设置 → 插件中启用此来源");
  if (tool && prefs.codexToolRules?.[source]?.[tool.ruleKey] === "deny")
    throw new Problem("此工具已在 Orbit 停用");
  if (tool && prefs.codexReadOnly?.[source] && !tool.readOnly)
    throw new Problem("此来源仅允许明确标注的只读工具");
}

/** 从 Codex 解析真实目标。客户端不能指定命令、地址、服务名或认证参数。 */
export async function toolSource(
  client: Client,
  id: string,
  access: ToolAccess,
): Promise<Source> {
  if (access.requireIdentity && !client.identified)
    throw new Problem("无法核实工具登录身份");
  authorize(access, id);
  const { config } = z
    .object({
      config: z.object({
        mcp_servers: z.record(z.string(), object).nullish(),
        apps: z.record(z.string(), object.nullish()).nullish(),
      }),
    })
    .parse(await client.call("config/read", { includeLayers: false }));
  const servers = config.mcp_servers ?? {};
  const server = Object.keys(servers).find(
    (n) => directoryKey("mcp", n) === id && n !== "codex_apps",
  );
  const disabled = Object.keys(servers).filter(
    (n) => n !== server && servers[n].enabled !== false && n !== "codex_apps",
  );
  if (server) {
    const settings = servers[server];
    if (settings.enabled === false) throw new Problem("本机 MCP 已停用");
    return {
      id,
      server,
      label: "MCP · " + server,
      disabled,
      config: settings,
      identity: directoryKey("binding", client.account, toolDigest(settings)),
    };
  }
  const { apps } = z
    .object({
      apps: z.array(
        z.object({
          id: z.string(),
          runtimeName: z.string().nullish(),
          enabled: z.boolean(),
          callable: z.boolean(),
        }),
      ),
    })
    .parse(await client.call("app/installed", {}));
  const app = apps.find((a) => directoryKey("app", a.id) === id);
  if (!app?.enabled || !app.callable)
    throw new Problem("应用未连接、已停用或没有调用权限，请核对本机 Codex");
  const settings = {
    ...config.apps?._default,
    ...Object.fromEntries(
      Object.entries(config.apps?.[app.id] ?? {}).filter(
        ([, value]) => value != null,
      ),
    ),
  };
  if (settings.enabled === false) throw new Problem("应用已停用");
  return {
    id,
    server: "codex_apps",
    connector: app.id,
    label: "应用 · " + (app.runtimeName || app.id),
    disabled,
    config: settings,
    identity: directoryKey(
      "binding",
      client.account,
      app.id,
      toolDigest(settings),
    ),
  };
}

/** 仅屏蔽非目标服务，覆盖项限本轮子进程。不能可靠表达的配置名拒绝拼成命令。 */
export function isolationArgs(source: Pick<Source, "connector" | "disabled">) {
  const args = source.connector ? [] : ["-c", "features.apps=false"];
  for (const name of source.disabled) {
    if (!/^[a-zA-Z0-9_-]+$/.test(name))
      throw new Problem("本机存在无法单独隔离的 MCP 名称，已取消启动");
    args.push("-c", "mcp_servers." + name + ".enabled=false");
  }
  return args;
}

/** 只允许当前连接器返回的工具，保留本机对具体操作的禁用和审批限制。 */
function allowed(
  source: Source,
  name: string,
  meta: Record<string, unknown>,
  readOnly: boolean,
  closed: boolean,
) {
  const config = source.config;
  if (
    meta.connector_id != null &&
    meta.connectorId != null &&
    meta.connector_id !== meta.connectorId
  )
    return false;
  const connector = meta.connector_id ?? meta.connectorId;
  if (source.connector ? connector !== source.connector : connector != null)
    return false;
  if (
    Array.isArray(config.enabled_tools) &&
    !config.enabled_tools.includes(name)
  )
    return false;
  if (
    Array.isArray(config.disabled_tools) &&
    config.disabled_tools.includes(name)
  )
    return false;
  const tool = z
    .object({
      enabled: z.boolean().nullish(),
      approval_mode: z.string().nullish(),
    })
    .safeParse((config.tools as Record<string, unknown> | undefined)?.[name]);
  const rule = tool.success ? tool.data : undefined;
  if (
    rule?.enabled === false ||
    (config.default_tools_enabled === false && rule?.enabled !== true)
  )
    return false;
  if (
    (config.destructive_enabled === false && !readOnly) ||
    (config.open_world_enabled === false && !closed)
  )
    return false;
  const links = object.safeParse(config.links);
  const promptLink =
    links.success &&
    Object.values(links.data).some(
      (link) =>
        object.safeParse(link).data?.default_tools_approval_mode === "prompt",
    );
  return {
    prompt:
      promptLink ||
      rule?.approval_mode === "prompt" ||
      config.default_tools_approval_mode === "prompt",
  };
}

/** 发现和审批后执行都逐页核对服务、账户、工具及参数结构，拒绝同名目标漂移。 */
export async function toolsFor(
  client: Client,
  source: Source,
  access: ToolAccess,
  threadId?: string,
  manage = false,
) {
  const tools = new Map<string, CodexTool & { environmentId?: string }>();
  const pages = new Set<string>(),
    names = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = inventory.parse(
      await client.call("mcpServerStatus/list", {
        threadId,
        serverName: source.server,
        connectorId: source.connector,
        detail: "toolsAndAuthOnly",
        cursor,
      }),
    );
    const prefs = access.prefs();
    for (const row of page.data) {
      if (row.name !== source.server) continue;
      if (row.toolsError)
        throw new Problem("读取工具失败，请检查本机服务与登录状态");
      for (const [name, item] of Object.entries(row.tools)) {
        if (name !== item.name || names.has(name))
          throw new Problem("工具名称不唯一，请核对服务配置");
        names.add(name);
        const meta = item._meta ?? {};
        const readOnly =
          item.annotations?.readOnlyHint === true &&
          item.annotations.destructiveHint !== true;
        const closed = item.annotations?.openWorldHint === false;
        const ruleKey = directoryKey("rule", source.id, name);
        const rule = prefs.codexToolRules?.[source.id]?.[ruleKey];
        if (rule === "deny" && !manage) continue;
        const permission = allowed(source, item.name, meta, readOnly, closed);
        if (!permission || (!readOnly && prefs.codexReadOnly?.[source.id]))
          continue;
        const schema = JSON.stringify(item.inputSchema);
        if (redact(schema) !== schema) continue;
        const key = directoryKey(
          "tool",
          source.id,
          source.identity,
          item.name,
          row.environmentId ?? "",
          // 认证连接、输出结构、权限提示及新增扩展字段变化均需重新选择。
          toolDigest(item),
        );

        tools.set(key, {
          ruleKey,
          source: source.id,
          label: source.label,
          name: item.name,
          key,
          description: redact(item.description ?? ""),
          schema,
          readOnly,
          reusable: readOnly && closed && !permission.prompt && rule !== "ask",
          environmentId: row.environmentId ?? undefined,
        });
      }
    }
    cursor = page.nextCursor ?? undefined;
    if (cursor && pages.has(cursor)) throw new Problem("本机工具目录分页异常");
    if (cursor) pages.add(cursor);
  } while (cursor);
  return [...tools.values()];
}

/** 目录签名和显示名称都必须与用户选择一致。 */
export function matchTool<T extends CodexTool>(tools: T[], ref: CodexToolRef) {
  const found = tools.find(
    (t) =>
      t.key === ref.key &&
      t.source === ref.source &&
      t.label === ref.label &&
      t.name === ref.name,
  );
  if (!found) throw new Problem("工具、权限或服务配置已变化，请重新选择");
  return found;
}

/** 只接收 JSON 对象。审批预览与实际投递使用同一份参数，拒绝携带可识别的密钥。 */
export function toolArguments(value: unknown) {
  return argumentSnapshot(value);
}

/** 绑定准许时的最终参数和有效规则。规则调整后允许重新发起预览，但不得沿用旧批准。 */
export function invocationProof(
  ref: CodexToolRef,
  args: unknown,
  access: ToolAccess,
) {
  const prefs = access.prefs();
  const rule = directoryKey("rule", ref.source, ref.name);
  return toolDigest([
    toolProof(ref, args),
    prefs.codexItems?.[ref.source],
    !!prefs.codexReadOnly?.[ref.source],
    prefs.codexToolRules?.[ref.source]?.[rule] ?? "default",
    prefs.appliedPreferences?.plugins !== false,
  ]);
}

/** 专用临时线程只调用明确选择的单个工具，不创建模型轮次，也不复用对话历史。 */
export async function invoke(
  client: Client,
  ref: CodexToolRef,
  args: Record<string, unknown>,
  access: ToolAccess,
  identity: string,
  approved: string,
  signal: AbortSignal,
) {
  const source = await toolSource(client, ref.source, access);
  if (source.identity !== identity)
    throw new Problem("来源配置已变化，请重新选择");
  matchTool(await toolsFor(client, source, access), ref);
  const result = z
    .object({
      thread: z.object({
        id: z.string().min(1),
        ephemeral: z.literal(true),
        environments: z.array(z.unknown()).length(0),
      }),
      sandbox: z.object({ type: z.literal("readOnly") }),
      approvalPolicy: z.literal("never"),
    })
    .parse(
      await client.call("thread/start", {
        ephemeral: true,
        approvalPolicy: "never",
        sandbox: "read-only",
        environments: [],
        dynamicTools: [],
        baseInstructions: "Orbit 工具连接",
        developerInstructions: "仅供单次已批准的工具调用，不提交模型请求。",
      }),
    );
  const threadId = result.thread.id;
  const latest = await toolSource(client, ref.source, access);
  if (latest.identity !== identity)
    throw new Problem("来源配置已变化，请重新选择");
  const tool = matchTool(await toolsFor(client, latest, access, threadId), ref);
  access.recheck?.();
  signal.throwIfAborted();
  authorize(access, ref.source, tool);
  if (invocationProof(tool, args, access) !== approved)
    throw new Problem("工具参数或授权已变化，请重新确认");
  const response = await client
    .call("mcpServer/tool/call", {
      threadId,
      server: source.server,
      environmentId: tool.environmentId,
      tool: tool.name,
      arguments: args,
    })
    .catch(() => {
      throw new Problem("无法确认工具是否执行，请先核对目标服务，避免重复操作");
    });
  const reply = z
    .object({
      isError: z.boolean().optional(),
      content: z.array(z.unknown()),
      structuredContent: z.unknown().optional(),
    })
    .safeParse(response);
  if (reply.success && reply.data.isError)
    throw new ToolReportedFailure(
      "工具返回失败，请先核对目标服务，避免重复执行",
    );
  if (!reply.success)
    throw new Problem(
      "工具返回错误或结果无法核实，请先核对目标服务，避免重复执行",
    );
  access.preview?.(toolBitmaps(reply.data.content, "mcp"));
  const lines = reply.data.content.flatMap((item) => {
    const text = z
      .object({ type: z.literal("text"), text: z.string() })
      .safeParse(item);
    return text.success ? [text.data.text] : [];
  });
  const output =
    lines.join("\n") ||
    JSON.stringify(reply.data.structuredContent) ||
    "调用完成，未返回文本结果";
  return redact(output);
}
