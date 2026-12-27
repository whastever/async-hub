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
/** 仅对实际运行的目录传入进程级信任，工作树和副本不需要把原目录传给 CLI。 */
function sessionTrust(paths: string[]) {
  const projects = Object.fromEntries(
    paths.map((p) => [p, { trust_level: "trusted" }]),
  );
  return "projects=" + table(projects);
}

type TrustConfig = { projects?: Record<string, unknown> | null };

/** 目录绑定可替代预先写入的信任，不能覆盖用户或其他配置层明确设置的拒绝。 */
function checkTrust(
  paths: string[],
  source: string[],
  config: TrustConfig,
  layers: { name: { type: string }; config: TrustConfig }[],
) {
  const trusted = z.object({ trust_level: z.literal("trusted") });
  // 会话参数优先级更高，必须同时核对原始配置层和实际生效值。
  const configs = [config, ...layers.map((l) => l.config)];
  for (const path of new Set([...source, ...paths])) {
    for (const layer of configs) {
      const value = layer.projects?.[path];
      if (value !== undefined && !trusted.safeParse(value).success)
        throw new ReadScopeError("Codex 信任设置存在冲突：" + path);
    }
  }
  // 缺少精确路径时，CLI 可能在线程启动时补写用户配置。
  for (const path of paths) {
    if (
      !trusted.safeParse(config.projects?.[path]).success ||
      !layers.some(
        (l) =>
          l.name.type === "sessionFlags" &&
          trusted.safeParse(l.config.projects?.[path]).success,
      )
    )
      throw new ReadScopeError("Codex 未应用本次目录信任：" + path);
  }
}

// 桌面端把浏览器客户端摘要写在用户层，CLI 会将其与本次传入的 set 合并。
const browserHashes = "NODE_REPL_TRUSTED_BROWSER_CLIENT_SHA256S";
const layerShell = z.object({
  set: z.record(z.string(), z.unknown()).nullish(),
}).nullish();

/** 只接受用户层原有的摘要列表，其他变量仍须与本次启动环境完全一致。 */
function checkShellEnv(
  actual: Record<string, string>,
  expected: Record<string, string>,
  layers: {
    name: { type: string };
    config: { shell_environment_policy?: z.infer<typeof layerShell> };
  }[],
) {
  const { [browserHashes]: hashes, ...rest } = actual;
  const sources = layers.filter(
    (l) => l.config.shell_environment_policy?.set?.[browserHashes] !== undefined,
  );
  if (
    !isDeepStrictEqual(rest, expected) ||
    (hashes !== undefined &&
      (!/^[a-fA-F0-9]{64}(,[a-fA-F0-9]{64})*$/.test(hashes) ||
        sources.length !== 1 ||
        sources[0].name.type !== "user" ||
        sources[0].config.shell_environment_policy?.set?.[browserHashes] !== hashes))
  )
    throw new ReadScopeError("Codex 命令环境变量与项目权限设置不匹配，已停止发送");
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
  const trusted = dev ? [dirname(snapshot.marker), cwd] : [];
  const flags = [
    'default_permissions="' + baseID + '"',
    "permissions." + baseID + ".filesystem=" + table(base),
    "permissions." + baseID + ".network.enabled=false",
    ...(dev
      ? [
          "permissions." + id + ".filesystem=" + table(files),
          "permissions." + id + ".network.enabled=false",
          sessionTrust(trusted),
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
                shell_environment_policy: layerShell,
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
    checkShellEnv(config.shell_environment_policy.set, env, layers);
    if (dev) checkTrust(trusted, dev.trust, config, layers);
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
  // 工作区仅信任实际选中的目录，不扩大到上级 Git 仓库或其他绑定。
  const source = direct.source ? [...direct.trust, direct.source] : direct.trust;
  const args = [
    ...isolationArgs({ disabled: account.disabled }),
    "-c",
    sessionTrust([cwd]),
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
  /** 在线程可能自动写入信任记录之前，检查进程信任及各层冲突。 */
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
              config: z.object({ projects, shell_environment_policy: layerShell }),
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
    checkShellEnv(config.shell_environment_policy.set, env, layers);
    checkTrust([cwd], source, config, layers);
    const current = JSON.stringify(layers.map((l) => [l.name.type, l.version]));
    if (
      (direct.configVersion !== undefined &&
        direct.configVersion !== current) ||
      (!full &&
        (config.sandbox_workspace_write?.writable_roots?.length ||
          config.sandbox_workspace_write?.network_access)) ||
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
