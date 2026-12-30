import { z } from "zod";
import { Problem } from "@orbit/protocol";
import type {
  LocalTool,
  LocalServer,
  Server,
  ServerCommand,
} from "@orbit/protocol/extensions/server-settings";
import { argumentSnapshot, toolDigest } from "./tool-identity";
export type LocalRun = Extract<ServerCommand["action"], { kind: "run" }>;

// 必须保留未知字段，防止输出结构、扩展权限或应用资源变化未反映在修订里。
const page = z.object({
  tools: z
    .array(
      z.looseObject({
        name: z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/),
        _meta: z.unknown().optional(),
        annotations: z
          .looseObject({
            readOnlyHint: z.boolean().optional(),
            destructiveHint: z.boolean().optional(),
          })
          .optional(),
        inputSchema: z
          .looseObject({
            properties: z.record(z.string(), z.unknown()).optional(),
          })
          .optional(),
      }),
    )
    .max(500),
  nextCursor: z.string().max(4096).optional(),
});

/** 核对每页的名称唯一性。只保留展示字段和完整定义的指纹，本次要读取的视图仅存活到调用结束。 */
export async function localCatalog(
  init: unknown,
  requested: string | undefined,
  load: (id: number, params: object) => Promise<unknown>,
  filter: (value: string) => string,
) {
  const info = z
    .object({ protocolVersion: z.string(), serverInfo: z.unknown().optional() })
    .parse(init);
  const seen = new Set<string>(),
    names = new Set<string>(),
    definitions: LocalTool[] = [];
  let cursor: string | undefined, meta: unknown;
  do {
    const { tools, nextCursor } = page.parse(
      await load(cursor ? 4 + seen.size : 2, cursor ? { cursor } : {}),
    );
    for (const tool of tools) {
      if (
        names.has(tool.name) ||
        filter(tool.name) !== tool.name ||
        names.size >= 500
      )
        throw new Problem("工具名重复、含敏感值或目录过大，请检查服务");
      names.add(tool.name);
      const keys = Object.keys(tool.inputSchema?.properties ?? {}).sort();
      const inputs = keys
        .filter((k) => /^[\p{L}\d_.-]{1,64}$/u.test(k) && filter(k) === k)
        .slice(0, 20);
      definitions.push({
        name: tool.name,
        readOnly:
          tool.annotations?.readOnlyHint === true &&
          tool.annotations.destructiveHint !== true,
        inputs,
        more: keys.length > inputs.length,
        digest: toolDigest([info, tool]),
      });
      if (tool.name === requested) meta = tool._meta;
    }
    cursor = nextCursor;
    if (cursor) {
      if (seen.has(cursor) || !tools.length || seen.size >= 500)
        throw new Problem("工具目录分页不完整，请重新连接");
      seen.add(cursor);
    }
  } while (cursor);
  return { definitions, meta };
}

/** 连接结果仅比较当前来源，不将同名的第三方工具认作同一实现。 */
export function catalogChanges(row: LocalServer, definitions: LocalTool[]) {
  const byName = new Map(row.definitions?.map((d) => [d.name, d]));
  const changes: string[] = [];
  for (const current of definitions) {
    const old = byName.get(current.name);
    if (old?.digest === current.digest) continue;
    const before = old ? (old.readOnly ? "声称只读" : "可能写入") + " → " : "";
    changes.push(
      (old
        ? "定义变化 "
        : row.tools.includes(current.name)
          ? "重新核对 "
          : "新增 ") +
        current.name +
        " · " +
        before +
        (current.readOnly ? "声称只读" : "可能写入"),
    );
  }
  for (const name of row.tools)
    if (!definitions.some((t) => t.name === name)) changes.push("移除 " + name);
  return changes;
}

/** 只展示配置的作用范围和字段名。原值及密文不进入参数摘要。 */
export function configFields(s: Server) {
  return {
    variables: [...s.fields.传递变量, ...s.fields.环境变量]
      .map((f) => f.name)
      .concat(
        s.fields.环境请求头.map((f) => f.value),
        s.token ? [s.token] : [],
      ),
    headers: [...s.fields.固定请求头, ...s.fields.环境请求头].map(
      (f) => f.name,
    ),
  };
}

/** 固定实际参数，不能用原始 JSON 中的重复键或被脱敏的字段蒙混审批。 */
export function runInput(action: LocalRun) {
  try {
    return argumentSnapshot(JSON.parse(action.args), 8192);
  } catch (e) {
    if (e instanceof Problem) throw e;
    throw new Problem("请输入 JSON 对象参数");
  }
}
