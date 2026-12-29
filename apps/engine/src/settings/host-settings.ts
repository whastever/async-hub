import { constants, accessSync, lstatSync, realpathSync } from "node:fs";
import { join, resolve, basename } from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  Problem,
  generationOptions,
  type GenerationSettings,
  type HostOverview,
  type SettingsCommand,
  type HandlerView,
} from "@orbit/protocol";
import type { Store } from "../store";
import type { CodexAccounts } from "../codex/codex-accounts";
import { profileTarget } from "./host-profile";
import { withHostInspection } from "../codex/codex";
import { projectRootAvailable } from "../development/project-folders";
const settingsKey = "host:generation";
const record = z.record(z.string(), z.unknown());
/** 只读取所选登录目录的已确认覆盖值。 */
export function generationDefaults(
  db: Store,
  accounts: CodexAccounts,
  host: string,
) {
  return db.record<GenerationSettings>(
    settingsKey,
    profileTarget(accounts, host).key,
  );
}
/** 配置包含密钥和完整命令，只对非敏感的白名单枚举与短标识做投影。 */
function obj(v: unknown) {
  return record.safeParse(v).data ?? {};
}
/** 未知标识不允许落入可执行处理器列表。 */
function label(v: unknown) {
  return typeof v === "string" && /^[\w.:@/+*-]{1,100}$/.test(v) ? v : "未知";
}
/** 文件授权支持嵌套模式，按访问级别统计，不回显可能含用户名或业务内容的路径。 */
function fileSummary(scope: unknown) {
  const counts = { read: 0, write: 0, none: 0, deny: 0 };
  const pending = [scope];
  let remaining = 4096;
  while (pending.length && remaining-- > 0) {
    const value = pending.pop();
    if (
      value === "read" ||
      value === "write" ||
      value === "none" ||
      value === "deny"
    ) {
      counts[value]++;
    } else if (value && typeof value === "object") {
      for (const child of Object.values(value)) {
        if (pending.length > remaining) return "规则过多，请在主机复核";
        pending.push(child);
      }
    }
  }
  if (pending.length) return "规则过多，请在主机复核";
  return (
    Object.entries(counts)
      .filter(([, count]) => count)
      .map(([access, count]) => access + " × " + count)
      .join(" / ") || "未声明"
  );
}
/** 将策略和配置分开列出，未声明值不视作许可。 */
function switchState(value: unknown) {
  return typeof value === "boolean" ? (value ? "开启" : "关闭") : "未声明";
}
/** 归并各层配置，明确展示 CLI 声明的权限和限制，不据此承诺工作线程已放行。 */
export function describeConfiguration(
  view: HostOverview,
  raw: unknown,
  managed: unknown,
) {
  const data = obj(raw),
    cfg = obj(data.config),
    req = obj(obj(managed).requirements),
    network = obj(req.network);
  const keys = [
    "model",
    "model_provider",
    "approval_policy",
    "approvals_reviewer",
    "web_search",
    "model_verbosity",
    "model_reasoning_summary",
    "sandbox_mode",
  ];
  const layers = Array.isArray(data.layers) ? data.layers : [];
  const domains = new Map<string, string>();
  /** 仅投影域名匹配项，避免泄露 URL、配置内容和路径。 */
  function rules(origin: string, n: Record<string, unknown>) {
    const list = (a: unknown) => (Array.isArray(a) ? a : []);
    for (const [name, value] of [
      ...Object.entries(obj(n.domains)),
      ...list(n.allowedDomains).map((v) => [v, "allow"]),
      ...list(n.deniedDomains).map((v) => [v, "deny"]),
      ...list(n.reviewDomains).map((v) => [v, "ask"]),
    ]) {
      if (typeof name !== "string" || !/^[\w.*-]{1,253}$/.test(name)) continue;
      const access =
        value === "allow" ? "允许" : value === "deny" ? "禁止" : "需审核";
      if (domains.get(origin + name) === access) continue;
      domains.set(origin + name, access);
      view.domains.push({ origin, domain: name, access });
    }
  }
  for (const item of layers) {
    const layer = obj(item),
      source = label(obj(layer.name).type),
      c = obj(layer.config);
    const values = keys
      .filter((k) => c[k] != null)
      .map((k) => k + "=" + label(c[k]));
    view.layers.push(
      source +
        (layer.disabledReason ? "（已停用）" : "") +
        " · " +
        (values.join(" / ") || "没有模型或权限覆盖"),
    );
    for (const [name, profile] of Object.entries(obj(c.permissions))) {
      const value = obj(profile);
      const fileRules = fileSummary(value.filesystem ?? value.file_system);
      const net = obj(value.network);
      view.layers.push(
        source +
          " / " +
          label(name) +
          " · 文件权限 " +
          fileRules +
          " · 网络 " +
          (typeof net.enabled === "boolean"
            ? net.enabled
              ? "允许"
              : "关闭"
            : "跟随主机"),
      );
      rules(source + " / " + label(name), net);
    }
  }
  view.layers.push(
    "当前会话进程 · " +
      keys
        .filter((k) => cfg[k] != null)
        .map((k) => k + "=" + label(cfg[k]))
        .join(" / "),
  );
  for (const k of [
    "allowedApprovalPolicies",
    "allowedApprovalsReviewers",
    "allowedSandboxModes",
    "allowedPermissionProfiles",
    "allowedWebSearchModes",
    "allowedModelProviders",
  ]) {
    const arr = req[k];
    if (!Array.isArray(arr)) continue;
    const values = arr.map(label);
    view.policy.push(k + " · " + (values.join(" / ") || "无可用选项"));
    if (k === "allowedWebSearchModes") view.allowed = values;
  }
  if (req.allowManagedHooksOnly === true) view.policy.push("仅限受管钩子");
  rules("管理员", network);
  const name = req.defaultPermissions ?? cfg.default_permissions;
  const net = obj(cfg.sandbox_workspace_write).network_access;
  const profile =
    typeof name === "string" ? obj(obj(cfg.permissions)[name]) : {};
  const active = obj(profile.network);
  if (typeof name === "string") {
    view.layers.push(
      "主机默认权限 · " +
        label(name) +
        " · 文件权限 " +
        fileSummary(profile.filesystem ?? profile.file_system),
    );
    rules("主机默认权限 / " + label(name), active);
  }
  view.network =
    "沙盒 " +
    label(cfg.sandbox_mode) +
    " · 工作区写入模式网络 " +
    switchState(net) +
    " · 默认权限网络 " +
    switchState(active.enabled) +
    " · 受管网络 " +
    switchState(network.enabled);
  view.local =
    "本地服务绑定 · " +
    (typeof network.allowLocalBinding === "boolean"
      ? network.allowLocalBinding
        ? "策略允许"
        : "策略拒绝"
      : "策略未声明") +
    " · 默认权限本机绑定 " +
    switchState(active.allow_local_binding) +
    (network.allowLocalBinding === false ||
    active.allow_local_binding === false ||
    active.enabled === false
      ? " · 存在限制，不允许直接绑定"
      : " · 服务可达性需另行核实") +
    "。本机绑定不等于外网权限。";
  return view;
}
/** 审核身份绑定真实目录、事件、来源和内容版本，来源变化后旧记录失效。 */
export function handlerRows(
  raw: unknown,
  root: string,
  trust: string[],
  plugins: boolean,
  managedOnly: boolean,
  suppressed: string[] = [],
) {
  const rows: HandlerView[] = [];
  const data = obj(raw).data;
  let warnings = 0;
  for (const group of Array.isArray(data) ? data : []) {
    const g = obj(group);
    for (const k of ["warnings", "errors"]) {
      const items = g[k];
      if (Array.isArray(items)) warnings += items.length;
    }
    for (const item of Array.isArray(g.hooks) ? g.hooks : []) {
      const v = obj(item),
        source = label(v.source),
        type = label(v.handlerType);
      const file =
        typeof v.sourcePath === "string" ? resolve(v.sourcePath) : undefined;
      const managed =
        v.isManaged === true ||
        v.trustStatus === "managed" ||
        !["user", "project", "plugin"].includes(source);
      const enabled = v.enabled === true && (source !== "plugin" || plugins);
      const eligible =
        enabled &&
        !managed &&
        !managedOnly &&
        typeof v.currentHash === "string" &&
        !!v.currentHash;
      const id = createHash("sha256")
        .update(
          JSON.stringify([
            root,
            source,
            file,
            v.eventName,
            v.pluginId,
            v.key,
            v.currentHash,
            type,
            v.displayOrder,
          ]),
        )
        .digest("hex");
      rows.push({
        id,
        source,
        file:
          file && ["hooks.json", "config.toml"].includes(basename(file))
            ? file
            : undefined,
        event: label(v.eventName),
        type,
        managed,
        enabled: enabled && !suppressed.includes(id),
        suppressed: suppressed.includes(id),
        toggle: eligible,
        trust: label(v.trustStatus),
        eligible: eligible && !suppressed.includes(id),
        approved: eligible && !suppressed.includes(id) && trust.includes(id),
        label: source === "plugin" ? label(v.pluginId) : source,
      });
    }
  }
  return { rows, warnings };
}
/** 读取已核准的项目目录；禁止由渲染端注入路径或文件名。 */
export async function inspectHost(
  db: Store,
  accounts: CodexAccounts,
  m: SettingsCommand,
): Promise<HostOverview> {
  const { root, key } = profileTarget(accounts, m.host),
    path = join(root, "config.toml");
  const folder = m.folder
    ? db
        .chatProjects()
        .flatMap((p) => p.folders ?? [])
        .find((f) => f.id === m.folder)
    : undefined;
  if (m.folder && (!folder || !projectRootAvailable(folder)))
    throw new Problem("项目目录已失效，请重新授权");
  const regular =
    !!lstatSync(path, { throwIfNoEntry: false })?.isFile() &&
    realpathSync(path) === path;
  let writable = false;
  try {
    if (regular) {
      accessSync(path, constants.W_OK);
      writable = true;
    }
  } catch {}
  const view: HostOverview = {
    path,
    regular,
    writable,
    defaults: generationDefaults(db, accounts, m.host),
    layers: [],
    policy: [],
    domains: [],
    network: "未能确认沙盒网络",
    local: "未能确认本机服务权限",
    handlers: [],
    warnings: 0,
    tools: [],
  };
  const a = m.action;
  if (a.kind === "open") return view;
  if (a.kind === "generation" && !a.settings) {
    db.dropRecord(settingsKey, key);
    view.defaults = undefined;
    return view;
  }
  const handlers = ["handlers", "suppress", "openHandler", "trust"].includes(
    a.kind,
  );
  try {
    return await withHostInspection(
      accounts,
      m.host,
      async (c) => {
        view.version = c.cliVersion;
        const raw = await c.call("config/read", {
          includeLayers: true,
          cwd: folder?.path,
        });
        const req = await c.call("configRequirements/read", {});
        describeConfiguration(view, raw, req);
        if (a.kind === "generation" && a.settings) {
          const opt = generationOptions(a.settings);
          if (view.allowed && !view.allowed.includes(opt.web!))
            throw new Problem("当前管理员策略未允许此搜索模式");
          db.putRecord(settingsKey, key, a.settings);
          view.defaults = a.settings;
        }
        if (handlers) {
          const data = await c.call("hooks/list", {
            cwds: folder ? [folder.path] : [],
          });
          const scope = key + ":" + (folder?.identity ?? "local");
          const trust = db.record<string[]>("host:hooks", scope) ?? [];
          const muted = db.record<string[]>("host:muted", scope) ?? [];
          const { rows, warnings } = handlerRows(
            data,
            scope,
            trust,
            db.settings().appliedPreferences?.plugins !== false,
            view.policy.includes("仅限受管钩子"),
            muted,
          );
          if (a.kind === "suppress") {
            const target = rows.find((h) => h.id === a.id && h.toggle);
            if (!target) throw new Problem("受管来源或处理器已变化");
            target.suppressed = a.suppress;
            target.enabled = target.eligible = !a.suppress;
            target.approved = false;
            db.putRecord(
              "host:muted",
              scope,
              rows.filter((h) => h.suppressed).map((h) => h.id),
            );
          }
          if (a.kind === "trust") {
            const targets = rows.filter(
              (h) => a.ids.includes(h.id) && h.eligible,
            );
            if (targets.length !== a.ids.length)
              throw new Problem("来源、内容或权限已变化，已停止本次审核");
            for (const row of targets) row.approved = a.trust;
          }
          const ids = rows.filter((h) => h.approved).map((h) => h.id);
          if (JSON.stringify(ids) !== JSON.stringify(trust))
            db.putRecord("host:hooks", scope, ids);
          view.handlers = rows;
          view.warnings = warnings;
        }
        return view;
      },
      handlers,
      db.settings().appliedPreferences?.plugins !== false,
    );
  } catch (e) {
    if (a.kind !== "inspect") throw e;
    view.error =
      e instanceof Problem &&
      /^(?:(?:config|requirements)\.toml|配置文件) 解析失败 · 第 \d{1,7} 行，第 \d{1,7} 列$/.test(
        e.message,
      )
        ? e.message
        : "主机配置未就绪，请检查本机 Codex 版本、登录和配置文件。";
    return view;
  }
}
