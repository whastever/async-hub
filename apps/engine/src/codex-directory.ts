import { createHash } from "node:crypto";
import { promises as fs, constants } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { z } from "zod";
import {
  Problem,
  attachmentLimit,
  codexEnabled,
  codexSkillRef,
  mentionsSkill,
  type CodexEntry,
  type CodexPolicy,
  type PromptInput,
} from "../../../packages/protocol/src";

type Reader = { call: (method: string, params: object) => Promise<unknown> };
type Skill = CodexEntry & { path: string };
const pluginList = z.object({
  marketplaces: z.array(
    z.object({
      name: z.string(),
      plugins: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          installed: z.boolean(),
          enabled: z.boolean(),
          localVersion: z.string().nullish(),
          version: z.string().nullish(),
          interface: z
            .object({
              displayName: z.string().nullish(),
              shortDescription: z.string().nullish(),
            })
            .nullish(),
        }),
      ),
    }),
  ),
  marketplaceLoadErrors: z.array(z.unknown()),
});
const skillsList = z.object({
  data: z
    .array(
      z.object({
        skills: z.array(
          z.object({
            name: z.string(),
            description: z.string(),
            path: z.string().min(1),
            enabled: z.boolean(),
            scope: z.string(),
            pluginId: z.string().nullish(),
            interface: z
              .object({ shortDescription: z.string().nullish() })
              .nullish(),
            shortDescription: z.string().nullish(),
            dependencies: z.object({ tools: z.array(z.unknown()) }).nullish(),
          }),
        ),
        errors: z.array(z.unknown()),
      }),
    )
    .min(1),
});

/** 仅将来源指纹存入本机偏好，来自窗口的参数不能指定路径或配置项。 */
export function directoryKey(kind: string, ...ids: string[]) {
  return createHash("sha256")
    .update(JSON.stringify([kind, ...ids]))
    .digest("hex");
}

/** 读取已安装插件与同一工作目录的技能，某个来源失败时保留其他可用项。 */
async function discover(client: Reader) {
  const plugins = new Map<string, CodexEntry>(),
    skills = new Map<string, Skill>(),
    warnings: string[] = [];
  try {
    const list = pluginList.parse(await client.call("plugin/installed", {}));
    if (list.marketplaceLoadErrors.length)
      warnings.push("部分插件来源读取失败");
    for (const source of list.marketplaces)
      for (const p of source.plugins) {
        if (!p.installed) continue;
        plugins.set(p.id, {
          key: directoryKey("plugin", p.id),
          kind: "插件",
          name: p.interface?.displayName || p.name,
          description: p.interface?.shortDescription || p.name,
          available: p.enabled,
          source: [source.name, p.localVersion || p.version]
            .filter(Boolean)
            .join(" · "),
        });
      }
  } catch {
    warnings.push("插件目录不可用");
  }
  try {
    const list = skillsList.parse(
      await client.call("skills/list", { forceReload: true }),
    );
    let partial = false;
    for (const row of list.data) {
      partial ||= row.errors.length > 0;
      for (const s of row.skills) {
        const plugin = s.pluginId ? plugins.get(s.pluginId) : undefined;
        const id = directoryKey("skill", s.name, s.path, s.pluginId ?? "");
        if (
          !codexSkillRef.safeParse({ key: id, name: s.name }).success ||
          !isAbsolute(s.path) ||
          basename(s.path) !== "SKILL.md"
        ) {
          partial = true;
          continue;
        }
        skills.set(id, {
          kind: "技能",
          key: id,
          name: s.name,
          path: s.path,
          available:
            s.enabled &&
            !s.dependencies?.tools.length &&
            (!s.pluginId || !!plugin?.available),
          description:
            s.interface?.shortDescription ||
            s.shortDescription ||
            s.description,
          source: plugin?.name || s.scope,
          parent: plugin?.key,
        });
      }
    }
    if (partial) warnings.push("部分技能未能加载");
  } catch {
    warnings.push("技能目录不可用");
  }
  return { plugins, skills, warnings };
}

/** 浏览目录时只读应用快照与配置摘要，不启动 MCP 服务或转发配置原文。 */
export async function directory(client: Reader) {
  const { plugins, skills, warnings } = await discover(client);
  const entries: CodexEntry[] = [
    ...plugins.values(),
    ...[...skills.values()].map(({ path: _, ...entry }) => entry),
  ];
  try {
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
    for (const a of apps)
      entries.push({
        key: directoryKey("app", a.id),
        kind: "应用",
        name: a.runtimeName || a.id,
        available: a.enabled && a.callable,
        description: !a.enabled
          ? "Codex 中已停用"
          : a.callable
            ? "Codex 报告可调用"
            : "Codex 当前不可调用",
        source: "本机应用快照",
      });
  } catch {
    warnings.push("应用快照不可用");
  }
  try {
    const { config } = z
      .object({
        config: z.object({
          mcp_servers: z
            .record(z.string(), z.object({ enabled: z.boolean().optional() }))
            .optional(),
        }),
      })
      .parse(await client.call("config/read", { includeLayers: false }));
    for (const [name, s] of Object.entries(config.mcp_servers ?? {}))
      entries.push({
        key: directoryKey("mcp", name),
        kind: "MCP",
        name,
        available: s.enabled !== false && name !== "codex_apps",
        description:
          s.enabled === false ? "配置已停用" : "配置已启用，未检测连接",
        source: "本机 MCP 配置",
      });
  } catch {
    warnings.push("MCP 配置不可用");
  }
  return { entries, warnings };
}

/** 候选和发送复用同一过滤条件，隐藏插件时同时隐藏其所有技能。 */
export async function skillMenu(client: Reader, policy?: CodexPolicy) {
  const { skills, warnings } = await discover(client);
  return {
    skills: [...skills.values()]
      .filter((s) => codexEnabled(s, policy))
      .map(({ key, name, description, source }) => ({
        key,
        name,
        description,
        scope: source,
      })),
    incomplete: !!warnings.length,
  };
}

/** 隔离线程不会自动展开技能。只读本次重新核验过的说明文件，不跟随文件链接或读取相邻资源。 */
async function instructions(skill: Skill, remaining: number) {
  try {
    const info = await fs.lstat(skill.path);
    if (!info.isFile() || info.size > remaining) throw Error();
    const file = await fs.open(
      skill.path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK,
    );
    try {
      const current = await file.stat();
      if (
        !current.isFile() ||
        current.ino !== info.ino ||
        current.dev !== info.dev ||
        current.size !== info.size
      )
        throw Error();
      const bytes = Buffer.alloc(info.size + 1);
      const { bytesRead } = await file.read(bytes);
      if (bytesRead !== info.size) throw Error();
      const body = new TextDecoder("utf-8", { fatal: true }).decode(
        bytes.subarray(0, bytesRead),
      );
      if (body.includes("\0") || !body.trim()) throw Error();
      return { body, bytesRead };
    } finally {
      await file.close();
    }
  } catch {
    throw new Problem("技能说明无法读取、已变化或超出附件限制，请重新选择");
  }
}

/** 重新匹配来源并在本轮临时加入技能说明，历史只保存用户可见的标记和来源指纹。 */
export async function selectedSkills(
  client: Reader,
  input: PromptInput,
  policy?: CodexPolicy,
) {
  const { skills } = await discover(client);
  const parts: (
    | { type: "skill"; name: string; path: string }
    | { type: "text"; text: string; text_elements: never[] }
  )[] = [];
  let remaining =
    attachmentLimit - input.files.reduce((n, f) => n + f.data.length, 0);
  for (const ref of input.skills ?? []) {
    const skill = skills.get(ref.key);
    if (
      !skill ||
      !codexEnabled(skill, policy) ||
      skill.name !== ref.name ||
      !mentionsSkill(input.text, ref.name)
    )
      throw new Problem("所选技能已停用或来源发生变化，请输入 $ 重新选择");
    const { body, bytesRead } = await instructions(skill, remaining);
    remaining -= bytesRead;
    parts.push(
      { type: "skill", name: skill.name, path: skill.path },
      {
        type: "text",
        text:
          "本轮显式选择的技能 $" +
          skill.name +
          (input.tool
            ? "，仅可使用所选工具和对话内容。\n"
            : "，请按以下说明处理用户请求。仅可使用对话和附件，缺少工具时明确说明。\n") +
          body,
        text_elements: [],
      },
    );
  }
  return parts;
}
/** 仅向引擎返回已启用的目录条目，渲染层不能指定 Codex 文件路径。 */
export async function skillLocation(
  client: Reader,
  key: string,
  policy?: CodexPolicy,
) {
  const s = (await discover(client)).skills.get(key);
  if (!s || !codexEnabled(s, policy) || basename(s.path) !== "SKILL.md")
    throw new Problem("Codex 技能来源不可用");
  return { path: s.path, parent: s.parent };
}
