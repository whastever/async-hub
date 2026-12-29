import { createHash } from "node:crypto";
import { lstatSync, realpathSync, constants, accessSync } from "node:fs";
import { basename, join, isAbsolute } from "node:path";
import { z } from "zod";
import {
  Problem,
  type NativeProviderView,
  type NativeProviderCommand,
} from "../../../packages/protocol/src";
import { profileTarget } from "./host-profile";
import { withProviderClient } from "./codex";
import type { CodexAccounts } from "./codex-accounts";

// 只投影 CLI 合同允许显示的身份字段，不暴露凭据、原始连接参数和环境变量的内容。
const provider = z.object({
  id: z.string().regex(/^[\w.-]{1,100}$/),
  name: z.string().min(1).max(150),
  canEdit: z.boolean(),
  baseUrl: z.string().nullish(),
  settings: z.object({
    type: z.string(),
    region: z.string().nullish(),
    profile: z.string().nullish(),
    location: z.string().nullish(),
    projectId: z.string().nullish(),
    credentialFile: z.string().nullish(),
    auth: z
      .object({ mode: z.string(), envKey: z.string().nullish() })
      .optional(),
  }),
});
const providers = z.object({
  defaultProviderId: z.string(),
  canChangeDefault: z.boolean(),
  data: z.array(provider).max(256),
});
type Rpc = { call: (method: string, params: object) => Promise<unknown> };
type Context = {
  target: string;
  managed: boolean;
  running: () => number;
  identity: string;
};
const busy = new Set<string>();
/** 只判断指定环境变量是否设置。凭据内容永远不离开当前进程。 */
function available(name: string) {
  return Object.hasOwn(process.env, name) && !!process.env[name]?.trim();
}
/** 核对用户主动选择的本机文件。仅检查路径、文件类型与可读性，不解析凭据。 */
function readable(path: string) {
  try {
    const file = lstatSync(path);
    if (
      !isAbsolute(path) ||
      !file.isFile() ||
      file.nlink !== 1 ||
      !path.toLowerCase().endsWith(".json") ||
      !file.size ||
      file.size > 1024 * 1024 ||
      realpathSync(path) !== path
    )
      return false;
    accessSync(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}
/** 解析内置、外部管理和可编辑层，精确绑定主机和当次版本。 */
export function projectProviders(
  raw: unknown,
  ctx: Context,
): NativeProviderView {
  const list = providers.parse(raw);
  const entries = list.data.map((item) => {
    const s = item.settings,
      base = item.baseUrl ? URL.parse(item.baseUrl) : null;
    const origin =
      base?.protocol === "https:" &&
      !base.username &&
      !base.password &&
      !base.search &&
      !base.hash
        ? base.origin
        : undefined;
    // 第三方代理不得冒充内置云服务接收当前设备的原生身份。解析失败时不授予接收资格。
    const trusted =
      !item.baseUrl ||
      (!!origin &&
        !base?.port &&
        ((s.type === "bedrock" &&
          /^(?:bedrock|bedrock-runtime)\.[a-z0-9-]+\.amazonaws\.com(?:\.cn)?$/.test(
            base!.hostname,
          )) ||
          (s.type === "gcp" &&
            /^(?:[a-z0-9-]+-)?aiplatform\.googleapis\.com$/.test(
              base!.hostname,
            ))));
    const editable =
      (s.type === "bedrock" &&
        trusted &&
        ["amazon-bedrock", "amazon-bedrock-runtime"].includes(item.id)) ||
      (s.type === "gcp" && trusted && item.id === "gcp") ||
      (s.type === "customGateway" &&
        !!origin &&
        !!s.auth &&
        ["environmentVariable", "none"].includes(s.auth.mode));
    let summary = "外部管理";
    if (s.type === "openai") summary = "内置登录";
    if (s.type === "bedrock")
      summary = [s.region || "默认区域", s.profile || "默认身份"].join(" · ");
    if (s.type === "gcp")
      summary = [
        s.projectId || "默认项目",
        s.location || "默认区域",
        s.credentialFile
          ? "指定凭据文件 · " + basename(s.credentialFile)
          : "默认凭据",
      ].join(" · ");
    if (s.type === "customGateway")
      summary = [
        origin ?? "未解析安全地址",
        s.auth?.mode === "environmentVariable"
          ? "变量 " + (s.auth.envKey || "未提供")
          : s.auth?.mode === "none"
            ? "免认证"
            : "外部认证",
      ].join(" · ");
    return {
      id: item.id,
      type: s.type,
      name: item.name,
      writable: ctx.managed && item.canEdit && editable,
      summary:
        !trusted && (s.type === "bedrock" || s.type === "gcp")
          ? "非默认云服务地址，仅外部管理"
          : summary,
      origin,
    };
  });
  return {
    entries,
    current: list.defaultProviderId,
    changeable: list.canChangeDefault && ctx.managed,
    managed: ctx.managed,
    running: ctx.running(),
    target: ctx.target,
    revision: createHash("sha256")
      .update(JSON.stringify([ctx.identity, list]))
      .digest("hex"),
  };
}
/** 每次变更都先读后写再核对回执，拒绝共享目录、过期确认和未选择的服务器。 */
export async function applyProvider(
  rpc: Rpc,
  ctx: Context,
  a: NativeProviderCommand["action"],
  approval?: string,
) {
  const read = async () =>
    providers.parse(await rpc.call("modelProvider/list", {}));
  const before = await read(),
    view = projectProviders(before, ctx);
  if (a.kind === "read") return view;
  if (a.kind === "variable") throw new Problem("环境检查不可交给远端");
  const entry = view.entries.find((v) => v.id === a.providerId);
  if (!entry || view.revision !== a.revision || !ctx.managed)
    throw new Problem("所选提供商或主机配置已变化，请重新读取独立登录");
  if (
    !approval ||
    (approval !== "native-confirmed" &&
      !(a.kind === "gcp" && a.file && isAbsolute(approval)))
  )
    throw new Problem("缺少本机确认");
  if (a.kind === "directory") {
    if (
      (entry.type === "customGateway" && !entry.origin) ||
      (["bedrock", "gcp"].includes(entry.type) && !entry.writable)
    )
      throw new Problem("请仅检查可信内置云服务或已核对的安全网关");
    if (
      a.aws &&
      (entry.type !== "bedrock" ||
        !["amazon-bedrock", "amazon-bedrock-runtime"].includes(entry.id))
    )
      throw new Problem("仅内置 Bedrock 接受 AWS 认证");
    const models = z
      .object({ data: z.array(z.unknown()) })
      .parse(
        await rpc.call("model/list", { modelProvider: entry.id, limit: 50 }),
      );
    return {
      ...view,
      message:
        "目录返回 " +
        models.data.length +
        " 项，仅证明目录响应，不代表推理权限。",
    };
  }
  if (ctx.running())
    throw new Problem("请先结束正在运行的对话再更改原生提供商");
  if (a.kind === "switch") {
    if (!view.changeable) throw new Problem("该登录不允许更改默认提供商");
    await rpc.call("modelProvider/default/set", { providerId: entry.id });
    const fresh = projectProviders(await read(), ctx);
    if (fresh.current !== entry.id)
      throw new Problem("未确认提供商已切换，请刷新核对");
    return {
      ...fresh,
      message:
        "已更改独立主机的原生默认值。下次新建原生进程生效，不修改已有会话或 Orbit 的模型路由。",
    };
  }
  if (!entry.writable) throw new Problem("所选提供商仅允许外部管理");
  const settings: Record<string, string | null> = {
    type: entry.type,
    providerId: entry.id,
  };
  if (a.kind === "bedrock" && entry.type === "bedrock") {
    settings.region = a.region;
    settings.profile = a.profile;
  } else if (a.kind === "gcp" && entry.type === "gcp") {
    if (a.file && !readable(approval))
      throw new Problem("凭据文件不是有效、可读的本机 JSON 文件");
    settings.projectId = a.projectId;
    settings.location = a.location;
    settings.credentialFile = a.file ? approval : null;
  } else if (a.kind === "gateway" && entry.type === "customGateway") {
    if (
      !available(a.name) ||
      /^(?:OPENAI_|CODEX_|AWS_|GOOGLE_|ORBIT_|HUB_)/i.test(a.name) ||
      !/^[A-Za-z][A-Za-z0-9_]*_(API_KEY|API_TOKEN|ACCESS_TOKEN)$/.test(a.name)
    )
      throw new Problem(
        "请设置专用模型凭据变量（后缀 _API_KEY、_API_TOKEN 或 _ACCESS_TOKEN）",
      );
    settings.envKey = a.name;
  } else throw new Problem("所选目标不支持此种配置");
  await rpc.call("modelProvider/config/write", { settings });
  const after = await read(),
    current = after.data.find((row) => row.id === entry.id)?.settings;
  if (
    !current ||
    Object.entries(settings).some(
      ([k, v]) =>
        k !== "providerId" &&
        (k === "envKey"
          ? current.auth?.envKey
          : (current[k as keyof typeof current] ?? null)) !== v,
    )
  )
    throw new Problem("未能确认变更结果，请刷新核对实际配置");
  return {
    ...projectProviders(after, ctx),
    message: "已核对原生提供商配置。账号权限与连接状态需单独检查。",
  };
}
/** 本机共享目录严格只读。原生修改仅在已确认的 Orbit 独立目录执行。 */
export async function nativeProvider(
  accounts: CodexAccounts,
  m: NativeProviderCommand,
  approval: string | undefined,
  running: () => number,
): Promise<NativeProviderView> {
  const a = m.action;
  if (a.kind === "variable") {
    if (approval !== "native-confirmed")
      throw new Problem("请先确认本机环境检查");
    return {
      entries: [],
      changeable: false,
      current: "",
      running: 0,
      target: "",
      revision: "",
      managed: false,
      message:
        a.name +
        (available(a.name) ? " 已设置。未检查有效期或服务权限。" : " 未提供。"),
    };
  }
  const { root, key } = profileTarget(accounts, m.host);
  const target = join(root, "config.toml"),
    managed = m.host !== "local" && !!accounts.resolve(m.host).root;
  const ctx = { managed, target, running, identity: key };
  if (busy.has(key)) throw new Problem("正在读取或更改该主机的提供商");
  busy.add(key);
  try {
    const file = lstatSync(target, { throwIfNoEntry: false });
    if (
      managed &&
      file &&
      (!file.isFile() || file.nlink !== 1 || realpathSync(target) !== target)
    )
      throw new Problem("配置文件不属于所选独立目录");
    const view = await accounts.network.run(true, () =>
      withProviderClient(
        accounts,
        m.host,
        (client) => applyProvider(client, ctx, a, approval),
        a.kind === "directory" ? a.aws : undefined,
      ),
    );
    if (m.host !== "local" && a.kind !== "read" && a.kind !== "directory")
      accounts.runtime(m.host).invalidate();
    return view;
  } catch (e) {
    if (e instanceof Problem) throw e;
    throw new Problem("请核对原生提供商接口、登录及权限，刷新确认实际状态");
  } finally {
    busy.delete(key);
  }
}
