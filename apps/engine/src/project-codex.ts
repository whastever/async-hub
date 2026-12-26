import { detectTools } from "./project-toolchain";
import { homedir, tmpdir } from "node:os";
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
  if (snapshot.direct) return directPolicy(snapshot, snapshot.direct);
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
        receivedConfig ??
          (await client.call("config/read", { cwd, includeLayers: true })),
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
    start: { ...common, environments },
    turn: { ...common, environments },
    check,
    validate,
    notification,
  };
}
export type ReadPolicy = ReturnType<typeof readPolicy>;

/** 原生工作区使用 CLI 内建沙箱。线程用 sandbox，轮次继承它，只显式更新审核人和环境。 */
function directPolicy(
  snapshot: ProjectSnapshot,
  direct: NonNullable<ProjectSnapshot["direct"]>,
) {
  const { cwd, account } = snapshot;
  const full = direct.approval === "full";
  const approvalsReviewer = full ? "user" : direct.approval;
  const approvalPolicy = full ? "never" : "on-request";
  const environments = [
    { environmentId: "local", cwd, runtimeWorkspaceRoots: [cwd] },
  ];
  const controls = {
    cwd,
    runtimeWorkspaceRoots: [cwd],
    approvalPolicy,
    approvalsReviewer,
  };
  const common = {
    ...controls,
    sandbox: full ? "danger-full-access" : "workspace-write",
    permissions: undefined,
  };
  const { node, pnpm } = detectTools(cwd);
  const env = {
    PATH: [
      ...(node ? [dirname(node.path)] : []),
      ...(pnpm ? [dirname(pnpm.path)] : []),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      minimalEnv.PATH,
    ].join(":"),
    LANG: minimalEnv.LANG,
    HOME: homedir(),
    TMPDIR: tmpdir(),
  };
  const off = [
    "apps",
    "hooks",
    "plugins",
    "multi_agent",
    "multi_agent_v2",
    "shell_snapshot",
    "memories",
  ];
  const args = [
    ...isolationArgs({ disabled: account.disabled }),
    // 仅覆盖受管树的精确路径，来源和显式拒绝仍从原始配置层核验。
    ...(direct.source
      ? ["-c", "projects=" + table({ [cwd]: { trust_level: "trusted" } })]
      : []),
    ...[
      "features.shell_tool=true",
      "features.unified_exec=true",
      "features.request_permissions_tool=true",
      "allow_login_shell=false",
      'web_search="disabled"',
      'shell_environment_policy.inherit="none"',
      "shell_environment_policy.set=" + table(env),
      ...off
        .filter((k) => !["apps", "hooks", "plugins"].includes(k))
        .map((k) => "features." + k + "=false"),
    ].flatMap((flag) => ["-c", flag]),
  ];
  const invalid =
    "Codex 当前工作区、沙箱或审批方式不匹配，请检查项目配置后重新授权";
  /** 在线程可能自动写入信任记录之前，检查既有信任及各层冲突。 */
  async function check(client: Client, received?: unknown) {
    try {
      await snapshot.verify();
    } catch {
      throw new ReadScopeError("工作区目录或说明已变化，请重新授权");
    }
    if (
      client.identity !== account.key ||
      client.home !== account.home ||
      client.cliVersion !== supportedCLI
    )
      throw new ReadScopeError("Codex 身份或版本已变化，请重新授权");
    const projects = z
      .record(z.string(), z.object({ trust_level: z.string().nullish() }))
      .nullish();
    const parsed = z
      .object({
        config: z.object({
          projects,
          features: z.record(z.string(), z.unknown()),
          shell_environment_policy: z.object({
            inherit: z.literal("none"),
            set: z.record(z.string(), z.string()),
          }),
          allow_login_shell: z.literal(false),
          web_search: z.literal("disabled"),
          mcp_servers: z
            .record(z.string(), z.object({ enabled: z.boolean().optional() }))
            .nullish(),
          project_root_markers: z.tuple([z.literal(".git")]).nullish(),
          project_doc_max_bytes: z.literal(account.maxBytes),
          project_doc_fallback_filenames: z.array(z.string()).nullish(),
          sandbox_workspace_write: z
            .object({
              writable_roots: z.array(z.string()).nullish(),
              network_access: z.boolean().nullish(),
            })
            .nullish(),
        }),
        layers: z
          .array(
            z.object({
              name: z.object({ type: z.string() }),
              version: z.string(),
              config: z.object({ projects }),
            }),
          )
          .min(1),
      })
      .safeParse(
        received ??
          (await client.call("config/read", { cwd, includeLayers: true })),
      );
    if (!parsed.success) throw new ReadScopeError(invalid);
    const { config, layers } = parsed.data;
    const root = direct.trust[0];
    // 实测 CLI 会为仅有上级信任的子目录补写用户配置，两处都需预先确认。
    if (
      (direct.source ? [direct.source, cwd] : [root, cwd]).some(
        (p) =>
          config.projects?.[p]?.trust_level !== "trusted" ||
          !layers.some(
            (l) =>
              l.name.type ===
                (direct.source && p === cwd ? "sessionFlags" : "user") &&
              l.config.projects?.[p]?.trust_level === "trusted",
          ),
      ) ||
      [...direct.trust, ...(direct.source ? [direct.source] : [])].some((p) =>
        layers.some(
          (l) =>
            l.config.projects?.[p] &&
            l.config.projects[p].trust_level !== "trusted",
        ),
      )
    )
      throw new ReadScopeError(
        direct.source
          ? "请先在 Codex 信任来源仓库，核对工作树是否被明确拒绝：" +
              direct.source +
              "、" +
              cwd
          : "请先在 Codex 信任项目根和当前目录，并核对沿途信任设置：" +
              [...new Set([root, cwd])].join("、"),
      );
    const current = JSON.stringify(layers.map((l) => [l.name.type, l.version]));
    if (
      (direct.configVersion !== undefined &&
        direct.configVersion !== current) ||
      (!full &&
        (config.sandbox_workspace_write?.writable_roots?.length ||
          config.sandbox_workspace_write?.network_access)) ||
      !isDeepStrictEqual(config.shell_environment_policy.set, env) ||
      !isDeepStrictEqual(
        config.project_doc_fallback_filenames ?? [],
        account.fallback,
      ) ||
      Object.values(config.mcp_servers ?? {}).some(
        (m) => m.enabled !== false,
      ) ||
      off.some((k) => config.features[k] !== false) ||
      config.features.request_permissions_tool !== true ||
      config.features.shell_tool !== true ||
      config.features.unified_exec !== true
    )
      throw new ReadScopeError(invalid);
    direct.configVersion = current;
  }
  const sandbox = full
    ? z.object({ type: z.literal("dangerFullAccess") })
    : z.object({
        type: z.literal("workspaceWrite"),
        networkAccess: z.literal(false),
        writableRoots: z.array(z.never()),
      });
  const settings = z.object({
    cwd: z.literal(cwd),
    modelProvider: z.literal("openai"),
    approvalPolicy: z.literal(approvalPolicy),
    approvalsReviewer: z.literal(approvalsReviewer),
    activePermissionProfile: z.null().optional(),
  });
  /** 发送正文前确认真实执行根、沙箱、项目说明和审核人，无自动降级。 */
  function validate(response: unknown, model: string) {
    const r = settings
      .extend({
        model: z.literal(model),
        sandbox,
        isolatedDynamicTools: z.literal(false).optional(),
        runtimeWorkspaceRoots: z.tuple([z.literal(cwd)]),
        instructionSources: z.array(z.string()),
        thread: z.object({
          id: z.string().min(1),
          ephemeral: z.literal(false),
          environments: z.unknown(),
        }),
      })
      .safeParse(response);
    if (
      !r.success ||
      !isDeepStrictEqual(r.data.thread.environments, environments) ||
      !isDeepStrictEqual(r.data.instructionSources, snapshot.sources)
    )
      throw new ReadScopeError(invalid);
    return r.data.thread.id;
  }
  /** 运行中的账号、环境或审批策略变化立即中断。 */
  function notification(
    method: string | undefined,
    params?: Record<string, unknown>,
  ) {
    if (method === "account/updated") throw new ReadScopeError(invalid);
    if (method !== "thread/settings/updated") return;
    const r = settings
      .extend({ sandboxPolicy: sandbox, environments: z.unknown() })
      .safeParse(params?.threadSettings);
    if (!r.success || !isDeepStrictEqual(r.data.environments, environments))
      throw new ReadScopeError(invalid);
  }
  return {
    args,
    common,
    start: { ...common, environments },
    turn: { ...controls, environments },
    check,
    validate,
    notification,
  };
}
