import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { Problem } from "../../../packages/protocol/src";
import type { Client } from "./codex";
import type { ProjectSnapshot } from "./project-snapshot";
import { isolationArgs } from "./codex-tools";

const rejected =
  "Codex 未确认项目权限范围，已停止发送，请检查本机权限配置与项目说明";
const minimalEnv = {
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  LANG: "en_US.UTF-8",
};
const disabled = [
  "multi_agent",
  "multi_agent_v2",
  "image_generation",
  "shell_snapshot",
  "exec_permission_approvals",
  "remote_plugin",
  "memories",
];
// 仅在 M0 验证过的 macOS CLI 上启用。其它版本保留普通对话。
export const supportedCLI = "0.180.0-alpha.5.1";
/** 权限或身份失配必须封存历史段，普通网络失败仍按原生检查点处理。 */
export class ReadScopeError extends Problem {}

/** 命名配置用 TOML 行内表，含点或空格的路径必须作为整体键传给 CLI。 */
function table(obj: Record<string, unknown>): string {
  return (
    "{" +
    Object.entries(obj)
      .map(
        ([key, value]) =>
          JSON.stringify(key) +
          "=" +
          (typeof value === "string"
            ? JSON.stringify(value)
            : table(value as Record<string, unknown>)),
      )
      .join(",") +
    "}"
  );
}
/** 进程默认只读。开发轮单独启用请求通道，仍禁止联网与整条命令提权。 */
export function readPolicy(snapshot: ProjectSnapshot) {
  const dev = snapshot.execution,
    cwd = snapshot.cwd;
  const approvalPolicy = dev ? "on-request" : "never";
  const baseID = "orbit-read-" + randomUUID(),
    id = dev ? "orbit-dev-" + randomUUID() : baseID;
  const env = dev
    ? {
        ...minimalEnv,
        PATH: dev.tools + "/bin:" + minimalEnv.PATH,
        HOME: dev.scratch,
        TMPDIR: dev.scratch,
        XDG_CACHE_HOME: dev.scratch + "/cache",
        XDG_DATA_HOME: dev.scratch + "/data",
        XDG_CONFIG_HOME: dev.scratch + "/config",
        CI: "true",
        PNPM_HOME: dev.scratch + "/pnpm",
        npm_config_offline: "true",
        ...(existsSync(dev.tools + "/openssl.cnf") && {
          OPENSSL_CONF: dev.tools + "/openssl.cnf",
        }),
      }
    : minimalEnv;
  const base = {
    ":minimal": "read",
    ":tmpdir": "deny",
    ":slash_tmp": "deny",
    [cwd]: {
      ".": "read",
      ".env": "deny",
      "**/.env": "deny",
      "**/*.env": "deny",
    },
    ...Object.fromEntries(snapshot.extra.map((path) => [path, "read"])),
  };
  const files = dev
    ? {
        ...base,
        [dev.tools]: "read",
        [dev.scratch]: "write",
        [cwd]: {
          ".": "write",
          ".env": "deny",
          "**/.env": "deny",
          "**/*.env": "deny",
          ".git": "read",
          ".codex": "read",
          ".agents": "read",
          node_modules: "read",
          ".orbit-boundary": "read",
          ...Object.fromEntries(
            dev.protectedNames.map((name) => [name, "read"]),
          ),
        },
      }
    : base;
  const flags = [
    'default_permissions="' + baseID + '"',
    "permissions." + baseID + ".filesystem=" + table(base),
    "permissions." + baseID + ".network.enabled=false",
    ...(dev
      ? [
          "permissions." + id + ".filesystem=" + table(files),
          "permissions." + id + ".network.enabled=false",
          "projects=" +
            table({
              [dirname(snapshot.marker)]: { trust_level: "trusted" },
              [cwd]: { trust_level: "trusted" },
            }),
        ]
      : []),
    'project_root_markers=[".orbit-boundary"]',
    'web_search="disabled"',
    "allow_login_shell=false",
    'shell_environment_policy.inherit="none"',
    "shell_environment_policy.set=" + table(env),
    "features.shell_tool=true",
    "features.unified_exec=true",
    "features.request_permissions_tool=" + !!dev,
    ...disabled.map((k) => "features." + k + "=false"),
  ];
  const args = [
    ...isolationArgs({ disabled: snapshot.account.disabled }),
    ...flags.flatMap((flag) => ["-c", flag]),
  ];
  const common = {
    cwd,
    runtimeWorkspaceRoots: [cwd],
    approvalPolicy,
    approvalsReviewer: "user",
    permissions: id,
  };
  const environments = [
    { environmentId: "local", cwd, runtimeWorkspaceRoots: [cwd] },
  ];
  let versions: string | undefined;
  /** 检查当前目录实际生效的所有配置层，禁止同名配置、额外读写、外联和授权漂移。 */
  async function check(client: Client, receivedConfig?: unknown) {
    try {
      await snapshot.verify();
    } catch (error) {
      throw new ReadScopeError(
        error instanceof Problem ? error.message : "项目快照已失效，请重新授权",
      );
    }
    if (
      client.identity !== snapshot.account.key ||
      client.cliVersion !== supportedCLI ||
      client.home !== snapshot.account.home
    )
      throw new ReadScopeError("Codex 账号、版本或目录已变化，请重新授权");
    const result = z
      .object({
        config: z.object({
          default_permissions: z.literal(baseID),
          projects: z.record(z.string(), z.unknown()).nullish(),
          project_doc_max_bytes: z.literal(snapshot.account.maxBytes),
          project_doc_fallback_filenames: z.array(z.string()).nullish(),
          project_root_markers: z.tuple([z.literal(".orbit-boundary")]),
          permissions: z.record(z.string(), z.unknown()),
          mcp_servers: z
            .record(z.string(), z.object({ enabled: z.boolean().optional() }))
            .nullish(),
          features: z.record(z.string(), z.unknown()).nullish(),
          web_search: z.literal("disabled"),
          allow_login_shell: z.literal(false),
          shell_environment_policy: z.object({
            inherit: z.literal("none"),
            set: z.record(z.string(), z.string()),
            experimental_use_profile: z.literal(false).nullish(),
          }),
        }),
        layers: z
          .array(
            z.object({
              name: z.object({ type: z.string() }),
              version: z.string(),
              config: z.object({
                permissions: z.record(z.string(), z.unknown()).optional(),
                projects: z.record(z.string(), z.unknown()).nullish(),
              }),
            }),
          )
          .min(1),
      })
      .safeParse(
        // 运行中的审批由生成循环接收，不在检查过程中另开读循环。
        receivedConfig ?? (await client.call("config/read", { cwd, includeLayers: true })),
      );
    if (!result.success) throw new ReadScopeError(rejected);
    const { config, layers } = result.data;
    if (dev) {
      const trust = (value: unknown) =>
        z.object({ trust_level: z.literal("trusted") }).safeParse(value)
          .success;
      if (
        !trust(config.projects?.[dev.trust[0]]) ||
        !trust(config.projects?.[cwd]) ||
        dev.trust.some(
          (p) =>
            (config.projects?.[p] !== undefined &&
              !trust(config.projects[p])) ||
            layers.some(
              (l) =>
                l.config.projects?.[p] !== undefined &&
                !trust(l.config.projects[p]),
            ),
        )
      )
        throw new ReadScopeError(
          "请先在 Codex 确认原项目根目录的信任，并核对上级或子目录的信任冲突",
        );
    }
    const entry = z
      .strictObject({
        description: z.null().optional(),
        extends: z.null().optional(),
        credentials: z.null().optional(),
        workspace_roots: z.record(z.string(), z.boolean()).nullish(),
        filesystem: z.record(z.string(), z.unknown()),
        network: z.record(z.string(), z.unknown()),
      })
      .safeParse(config.permissions[id]);
    if (!entry.success) throw new ReadScopeError(rejected);
    if (dev) {
      const def = config.permissions[baseID];
      if (
        !isDeepStrictEqual(def, {
          ...(config.permissions[id] as object),
          filesystem: {
            ...("glob_scan_max_depth" in entry.data.filesystem && {
              glob_scan_max_depth: null,
            }),
            ...base,
          },
        }) ||
        layers.some(
          (l) =>
            l.name.type !== "sessionFlags" && l.config.permissions?.[baseID],
        )
      )
        throw new ReadScopeError(rejected);
    }
    const { glob_scan_max_depth, ...actual } = entry.data.filesystem;
    const { enabled, ...net } = entry.data.network;
    const current = JSON.stringify(layers.map((l) => [l.name.type, l.version]));
    if (
      enabled !== false ||
      Object.values(net).some((v) => v != null) ||
      glob_scan_max_depth != null ||
      !isDeepStrictEqual(actual, files) ||
      !isDeepStrictEqual(
        config.project_doc_fallback_filenames ?? [],
        snapshot.account.fallback,
      ) ||
      Object.keys(entry.data.workspace_roots ?? {}).length ||
      !isDeepStrictEqual(config.shell_environment_policy.set, env) ||
      Object.values(config.mcp_servers ?? {}).some(
        (v) => v.enabled !== false,
      ) ||
      ["apps", "hooks", "plugins", ...disabled].some(
        (k) => config.features?.[k] !== false,
      ) ||
      config.features?.request_permissions_tool !== !!dev ||
      config.features?.shell_tool !== true ||
      config.features?.unified_exec !== true ||
      !layers.some(
        (l) => l.name.type === "sessionFlags" && l.config.permissions?.[id],
      ) ||
      layers.some(
        (l) => l.name.type !== "sessionFlags" && l.config.permissions?.[id],
      ) ||
      (versions !== undefined && versions !== current)
    )
      throw new ReadScopeError(rejected);
    versions = current;
  }
  /** 对返回的真实目录、权限、说明文件和执行环境作严格比对，不能只判断 sandbox.type。 */
  function validate(response: unknown, model: string) {
    const r = z
      .object({
        isolatedDynamicTools: z.literal(false).optional(),
        model: z.literal(model),
        modelProvider: z.literal("openai"),
        approvalPolicy: z.literal(approvalPolicy),
        approvalsReviewer: z.literal("user"),
        cwd: z.literal(cwd),
        activePermissionProfile: z.object({
          id: z.literal(id),
          extends: z.null().optional(),
        }),
        runtimeWorkspaceRoots: z.tuple([z.literal(cwd)]),
        sandbox: z.object({
          type: z.literal(dev ? "workspaceWrite" : "readOnly"),
          ...(dev && {
            writableRoots: z.tuple([z.literal(dev.scratch)]),
            excludeSlashTmp: z.literal(true),
            excludeTmpdirEnvVar: z.literal(true),
          }),
          networkAccess: z.literal(false),
        }),
        instructionSources: z.array(z.string()),
        thread: z.object({
          id: z.string().min(1),
          ephemeral: z.literal(false),
          environments: z.tuple([
            z.object({
              environmentId: z.literal("local"),
              cwd: z.literal(cwd),
              runtimeWorkspaceRoots: z.tuple([z.literal(cwd)]),
            }),
          ]),
        }),
      })
      .safeParse(response);
    if (
      !r.success ||
      !isDeepStrictEqual(r.data.instructionSources, snapshot.sources)
    )
      throw new ReadScopeError(rejected);
    return r.data.thread.id;
  }
  /** 线程设置可能在等待一般 RPC 回执时变化，同样必须即时中断。 */
  function notification(
    method: string | undefined,
    params?: Record<string, unknown>,
  ) {
    if (method === "account/updated")
      throw new ReadScopeError("Codex 登录状态变化，请重新授权");
    if (method !== "thread/settings/updated") return;
    const settings = z
      .object({
        cwd: z.literal(cwd),
        modelProvider: z.literal("openai"),
        approvalsReviewer: z.literal("user"),
        approvalPolicy: z.literal(approvalPolicy),
        activePermissionProfile: z.object({
          id: z.literal(id),
          extends: z.null().optional(),
        }),
        sandboxPolicy: z.object({
          type: z.literal(dev ? "workspaceWrite" : "readOnly"),
          ...(dev && {
            writableRoots: z.tuple([z.literal(dev.scratch)]),
            excludeSlashTmp: z.literal(true),
            excludeTmpdirEnvVar: z.literal(true),
          }),
          networkAccess: z.literal(false),
        }),
        environments: z.unknown(),
      })
      .safeParse(params?.threadSettings);
    if (
      !settings.success ||
      !isDeepStrictEqual(settings.data.environments, environments)
    )
      throw new ReadScopeError("项目权限已变化，已停止本轮");
  }
  return {
    args,
    common,
    turn: { ...common, environments },
    check,
    validate,
    notification,
  };
}
export type ReadPolicy = ReturnType<typeof readPolicy>;
