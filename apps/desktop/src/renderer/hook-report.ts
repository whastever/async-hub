import { desktopEvents, type DesktopEvent, type Prefs } from "../../../../packages/protocol/src";

export type HandlerInfo = {
  event: string;
  handler: string;
  matcher: string;
  timeout: string;
  // 文件位置及脱敏结构仅用于当前页面，不保存原始命令或提示词。
  location?: string;
  masked?: string;
};
export type HookReport = { source: string; handlers: HandlerInfo[]; issues: string[] };

/** 只列出引擎桌面事件实际使用的固定动作，未配置计时器时不伪造超时。 */
export function localHandlers(prefs: Prefs): HookReport {
  const report: HookReport = { source: "Orbit · 本机偏好", handlers: [], issues: [] };
  for (const [key, action] of Object.entries(prefs.hooks ?? {})) {
    if (
      !Object.hasOwn(desktopEvents, key) ||
      !action ||
      !["record", "banner", "off"].includes(action)
    ) {
      report.issues.push("存在无法识别的事件或动作，请重新保存事件偏好。");
      continue;
    }
    if (action === "off") continue;
    const event = desktopEvents[key as DesktopEvent];
    const base = { event, matcher: "该事件的全部记录", timeout: "不适用（同步）" };
    report.handlers.push({ ...base, handler: "本机记录" });
    if (action === "banner") report.handlers.push({ ...base, handler: "主窗口提示" });
  }
  return report;
}

/** 文件内容只作结构判断，禁止求值匹配器、命令、外部路径或解析原始凭据。 */
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** 标明配置中的具体数组位置。只使用预先定义的字段，绝不序列化来源对象。 */
function declaration(event: string, g: number, h: number, type: unknown) {
  const shape =
    type === "mcp_tool"
      ? { type, server: "已隐藏", tool: "已隐藏", arguments: "已隐藏" }
      : type === "command"
        ? { type, command: "已隐藏" }
        : { type: type === "agent" ? "agent" : "prompt", prompt: "已隐藏" };
  return {
    location: "hooks." + event + "[" + g + "].hooks[" + h + "]",
    masked: JSON.stringify(shape, null, 2),
  };
}

/** 仅解析用户选中的声明。可向本页的差异比较器提供短期输入，原文不进入报告。 */
export function inspectHooks(
  sources: { name: string; text?: string; error?: string }[],
  compare?: (source: string, location: string, content: string) => void,
): HookReport[] {
  const seen = new Map<string, string>();
  return sources.map(({ name, text, error }, i) => {
    const source = i + 1 + " · " + name;
    const result: HookReport = { source, handlers: [], issues: [] };
    let data: unknown;
    if (error) {
      result.issues.push(error);
      return result;
    }
    if (name.toLowerCase() === "config.toml") {
      // 只标出 hooks 的内联节，不把其他配置值当脚本，也不回显原始行。
      for (const [index, line] of (text ?? "").split(/\r?\n/).entries()) {
        const match = line.match(/^\s*\[\[?hooks\.([A-Za-z0-9_-]+)(?:\.hooks)?\]\]?\s*(?:#.*)?$/);
        if (match)
          result.handlers.push({
            event: match[1],
            matcher: "内联配置",
            handler: "配置节 · 第 " + (index + 1) + " 行",
            timeout: "未解析",
            location: "第 " + (index + 1) + " 行",
            masked: match[0].split("#")[0].trim(),
          });
        if (/^\s*hooks\s*=/.test(line))
          result.issues.push("第 " + (index + 1) + " 行含内联 hooks，需在来源文件核对。");
      }
      if (!result.handlers.length)
        result.issues.push("未识别到独立的 hooks 事件节。仅识别节名，不执行 TOML。");
      return result;
    }
    try {
      data = JSON.parse(text ?? "");
    } catch {
      result.issues.push("JSON 解析失败，请检查文件格式。");
      return result;
    }
    if (!object(data) || !object(data.hooks)) {
      result.issues.push("缺少 hooks 事件表。");
      return result;
    }
    for (const [event, groups] of Object.entries(data.hooks)) {
      if (!/^[a-zA-Z][\w.-]{0,79}$/.test(event) || !Array.isArray(groups)) {
        result.issues.push("事件名或匹配组格式错误。");
        continue;
      }
      for (const [g, group] of groups.entries()) {
        const row = event + " · 第 " + (g + 1) + " 组";
        if (
          !object(group) ||
          !Array.isArray(group.hooks) ||
          !group.hooks.length ||
          (group.matcher !== undefined && typeof group.matcher !== "string")
        ) {
          result.issues.push(row + " 缺少处理程序或匹配条件无效。");
          continue;
        }
        const matcher = typeof group.matcher === "string" && group.matcher ? group.matcher : "全部";
        for (const [h, hook] of group.hooks.entries()) {
          const label = row + " · #" + (h + 1);
          const short = event === "Interrupt" || event === "SessionEnd";
          if (object(hook) && (hook.type === "prompt" || hook.type === "agent")) {
            const info = declaration(event, g, h, hook.type);
            compare?.(source, info.location, JSON.stringify(hook));
            result.handlers.push({
              ...info,
              event,
              matcher,
              handler: (hook.type === "prompt" ? "提示词" : "智能体") + " · 仅识别，无法执行",
              timeout: "未接入",
            });
            continue;
          }
          if (!object(hook) || (hook.type !== "command" && hook.type !== "mcp_tool")) {
            result.issues.push(label + " 无法识别处理程序类型。");
            continue;
          }
          const command = hook.type === "command";
          if (
            command
              ? typeof hook.command !== "string" || !hook.command.trim()
              : typeof hook.server !== "string" ||
                !hook.server ||
                typeof hook.tool !== "string" ||
                !hook.tool
          ) {
            result.issues.push(label + " 缺少命令或 MCP 目标。");
            continue;
          }
          if (
            command
              ? hook.server !== undefined || hook.tool !== undefined
              : hook.command !== undefined
          )
            result.issues.push(label + " 命令与 MCP 字段冲突，按 type 标记展示，未覆盖另一来源。");
          const timeout = hook.timeout === undefined ? (short ? 1 : 600) : hook.timeout;
          if (
            typeof timeout !== "number" ||
            !Number.isFinite(timeout) ||
            timeout <= 0 ||
            (short && timeout > 3)
          ) {
            result.issues.push(label + " 超时无效" + (short ? "，上限为 3 秒。" : "。"));
            continue;
          }
          const identity = JSON.stringify([
            event,
            matcher,
            hook.type,
            command ? hook.command : [hook.server, hook.tool, hook.arguments],
          ]);
          const first = seen.get(identity);
          if (first)
            result.issues.push(
              label + " 与 " + first + " 匹配相同处理程序，来源合并后可能重复触发，不互相覆盖。",
            );
          else seen.set(identity, source + " · " + label);
          const info = declaration(event, g, h, hook.type);
          compare?.(source, info.location, JSON.stringify(hook));
          result.handlers.push({
            ...info,
            event,
            matcher,
            handler: (command ? "命令" : "MCP 工具") + " · " + (g + 1) + "." + (h + 1),
            timeout: timeout + " 秒" + (hook.timeout === undefined ? "（默认）" : ""),
          });
        }
      }
    }
    return result;
  });
}

/** 不合并文件或推断优先级，内联节和独立声明事件重合时提示核对。 */
export function overlaps(reports: HookReport[], report: HookReport) {
  const inline = report.source.toLowerCase().endsWith(" · config.toml");
  return reports.some(
    (other) =>
      other !== report &&
      other.source.toLowerCase().endsWith(" · config.toml") !== inline &&
      other.handlers.some((h) => report.handlers.some((r) => r.event === h.event)),
  );
}

/** 短期比较手选文件和处理程序。摘要值不渲染、不落盘，切页即丢弃。 */
async function fingerprint(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest)).join(".");
}

/** 一次解析得到脱敏报告及可按来源和声明位置比较的摘要。 */
export async function reviewHooks(files: Parameters<typeof inspectHooks>[0]) {
  const signatures = new Map<string, string>();
  const pending: Promise<void>[] = [];
  const reports = inspectHooks(files, (source, location, content) => {
    pending.push(
      fingerprint(content).then((id) => {
        signatures.set(source + "/" + location, id);
      }),
    );
  });
  await Promise.all([
    ...pending,
    ...reports.map(async (r, index) => {
      const item = files[index];
      signatures.set(r.source, await fingerprint(item.text ?? item.error ?? ""));
    }),
  ]);
  return { reports, signatures };
}

/** 逐项报告位置和差异类别。相同行数下的隐藏字段变化同样触发重审。 */
export function hookChanges(
  previous: Awaited<ReturnType<typeof reviewHooks>>,
  current: Awaited<ReturnType<typeof reviewHooks>>,
) {
  const changes = new Map<string, string[]>();
  for (const report of current.reports) {
    const id = report.source,
      prior = previous.reports.find((r) => r.source === id);
    if (!prior || previous.signatures.get(id) === current.signatures.get(id)) continue;
    const before = new Map(prior.handlers.map((h) => [h.location, h]));
    const lines: string[] = [];
    for (const handler of report.handlers) {
      const key = handler.location,
        old = before.get(key);
      before.delete(key);
      if (!old) {
        lines.push(key + " · 新增");
        continue;
      }
      const fields: string[] = [];
      if (old.handler !== handler.handler) fields.push("处理类型");
      if (old.timeout !== handler.timeout) fields.push("超时");
      if (old.matcher !== handler.matcher) fields.push("匹配条件");
      if (previous.signatures.get(id + "/" + key) !== current.signatures.get(id + "/" + key))
        fields.push("处理程序内容（已隐藏）");
      if (fields.length) lines.push(key + " · " + fields.join("、") + "已更改");
    }
    for (const location of before.keys()) lines.push(location + " · 已移除");
    if (!lines.length) lines.push("文件内容已变化，未识别到可展示的处理程序差异。");
    changes.set(id, lines);
  }
  return changes;
}
